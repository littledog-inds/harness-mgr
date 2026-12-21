// Real hm subprocesses in a private, offline profile. Never print command output on failure.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordError } from '../../src/error-journal.js';
import { writeFileAtomic } from '../../src/fs-safe.js';

const write = (file, text) => writeFileAtomic(file, text, { mode: 0o600 });
const read = (file) => fs.readFileSync(file, 'utf8');
const load = (file) => JSON.parse(read(file));

async function backups({ home, work, root, env, hm, privateOutput }) {
  const settings = path.join(home, '.claude', 'settings.json');
  const marker = crypto.randomUUID();
  const original = JSON.stringify({ theme: 'dark', fixture: marker });
  const changed = '{"theme":"light"}';
  write(settings, original);
  const { snapshot } = await hm('backup', 'create');
  assert.ok(snapshot.id && snapshot.entries.length);
  const vault = path.join(work, 'vault');
  fs.mkdirSync(vault, { mode: 0o700 });
  const added = await hm('backup', 'remote', 'add', 'vault', 'dir', vault);
  assert.equal(added.remote.encryption, 'aes-256-gcm');
  assert.ok((await hm('backup', 'remote', 'init', 'vault', '--yes')).ok);
  const push = await hm('backup', 'push', 'vault');
  assert.equal(push.uploadedSnapshots, 1);
  assert.ok(push.uploadedBlobs > 0);
  for (const entry of fs.readdirSync(vault, { recursive: true, withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink());
    if (entry.isFile()) {
      const data = read(path.join(entry.parentPath, entry.name));
      assert.ok(!data.includes(marker), 'plaintext settings in encrypted remote');
      privateOutput(data);
    }
  }

  // A pull into the sender's store could succeed without downloading a single blob.
  const sender = env.HM_BACKUP_DIR;
  env.HM_BACKUP_DIR = path.join(root, 'receiver');
  await hm('backup', 'remote', 'connect', 'vault', 'dir', vault);
  const pull = await hm('backup', 'pull', 'vault');
  assert.equal(pull.pulledSnapshots, 1);
  assert.equal(pull.downloadedBlobs, push.uploadedBlobs);
  write(settings, changed);
  const remote = await hm('backup', 'restore', push.machineId + '/latest', '--rebase', '--yes');
  assert.ok(remote.restored.length && read(settings) === original, 'remote restore lost settings');

  // verify counts local manifests. Snapshot the restored files before checking this store.
  await hm('backup', 'create');
  const receiver = await hm('backup', 'verify');
  assert.ok(receiver.healthy && receiver.checkedSnapshots > 0 && receiver.checkedBlobs > 0);
  delete env.HM_BACKUP_PASSPHRASE;
  env.HM_BACKUP_DIR = sender;
  const verified = await hm('backup', 'verify');
  assert.ok(verified.healthy && verified.checkedSnapshots === 1 && verified.checkedBlobs > 0);
  const saved = await hm('backup', 'export', snapshot.id, 'saved');
  const imported = await hm('backup', 'import', 'saved');
  assert.equal(imported.importedFrom, snapshot.id);
  assert.ok(saved.exported.length && saved.exported.length === imported.imported.length);
  write(settings, changed);
  const rollback = await hm('backup', 'rollback', imported.snapshotId, '--harness', 'claude', '--yes');
  assert.ok(rollback.restored.length && read(settings) === original, 'rollback lost imported settings');
  const undo = await hm('undo', rollback.preRestoreSnapshotId, '--yes');
  assert.ok(undo.restored.length && read(settings) === changed, 'undo did not reverse rollback');

  const newest = await hm('backup', 'create');
  const prune = await hm('backup', 'prune', '--include-manual');
  assert.ok(prune.prunedSnapshots.includes(snapshot.id));
  assert.ok(!prune.prunedSnapshots.includes(newest.snapshot.id));
  assert.ok((await hm('backup', 'verify')).healthy);
}

async function ecosystem({ home, work, hm, text, secret }) {
  write(path.join(work, 'AGENTS.md'), '# Local instructions\n');
  await hm('rules', 'sync', '--targets', 'claude', '--yes');
  assert.match(read(path.join(work, 'CLAUDE.md')), /^@AGENTS\.md$/m);
  const rule = path.join(work, '.cursor', 'rules', 'sample.mdc');
  write(rule, '---\nalwaysApply: true\n---\nSample\n');
  await hm('rules', 'lazy-load', '--all', '--globs', 'src/**', '--yes');
  assert.match(read(rule), /globs: "src\/\*\*"\s+alwaysApply: false/);

  const skill = (dir) => path.join(home, dir, 'skills', 'sentinel', 'SKILL.md');
  const canonical = '---\nname: sentinel\ndescription: A fixture\n---\nMarker\n';
  write(skill('.agents'), canonical);
  write(skill('.claude'), canonical.replace('Marker', 'Old'));
  await hm('skills', 'sync', 'sentinel', '--source', 'agents', '--strategy', 'copy', '--yes');
  assert.equal(read(skill('.claude')), canonical);
  await hm('skills', 'lazy-load', 'sentinel', '--source', 'claude', '--disable-model-invocation', '--yes');
  assert.match(read(skill('.claude')), /disable-model-invocation: true/);
  assert.equal(read(skill('.agents')), canonical);

  const fixture = { command: 'node', args: ['fixture.js'] };
  write(path.join(work, 'hm.mcp.json'), JSON.stringify({ mcpServers: { fixture } }));
  await hm('mcp', 'sync', '--targets', 'claude', '--yes');
  const server = load(path.join(work, '.mcp.json')).mcpServers.fixture;
  assert.equal(server.command, fixture.command);
  assert.deepEqual(server.args, fixture.args);

  const input = JSON.stringify({ model: { display_name: 'Sentinel' } }) + '\n';
  assert.equal((await text(['statusline', 'render', '--segments', 'model'], input)).trim(), 'Sentinel');
  await hm('statusline', 'sync', '--targets', 'claude', '--preset', 'minimal', '--yes');
  const settings = load(path.join(home, '.claude', 'settings.json'));
  assert.match(settings.statusLine.command, /hm statusline render --segments model,cwd/);
  assert.equal(settings.theme, 'light');

  const dot = path.join(work, 'dot');
  write(path.join(dot, '.gitignore'), '# preserve\n');
  write(path.join(dot, 'configs', 'claude', 'settings.json'), '{}');
  await hm('dotfiles', 'protect', '--source', dot, '--yes');
  const ignore = read(path.join(dot, '.gitignore'));
  assert.ok(ignore.startsWith('# preserve') && ignore.includes('.env'));
  const status = await hm('dotfiles', 'status', '--source', dot);
  assert.ok(status.items.length > 0 && status.summary.total === status.items.length);
  const profile = shellFixture(home, secret);
  write(profile.path, '# sandbox marker\n' + profile.assignment + '\n');
  const shell = await hm('shell', '--show', profile.id);
  assert.equal(shell.profile.id, profile.id);
  assert.ok(shell.redacted && shell.content.includes('sandbox marker'));
}

export function shellFixture(home, secret, platform = process.platform) {
  if (platform === 'win32') {
    return {
      id: 'pwsh',
      path: path.win32.join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      assignment: `$env:CONTEXT7_API_KEY = '${secret}'`,
    };
  }
  return { id: 'zshrc', path: path.posix.join(home, '.zshrc'), assignment: 'export CONTEXT7_API_KEY=' + secret };
}

export function repairFixture(win) {
  return win
    ? '@echo off\r\nif "%~1 %~2"=="pm repair" echo repaired>repair-marker\r\nif "%~1"=="doctor" if not exist repair-marker exit /b 1\r\necho 1.2.3\r\n'
    : '#!/bin/sh\ncase "$1 $2" in "pm repair") echo repaired > repair-marker;; "doctor ") test -f repair-marker;; *) echo 1.2.3;; esac\n';
}

// A confined executable records the repair. The subsequent native doctor fails without it.
async function maintenance({ env, root, home, work, npmBin, hm }) {
  const win = process.platform === 'win32';
  const bin = win ? 'hermes.cmd' : 'hermes';
  const script = repairFixture(win);
  const active = path.join(npmBin, bin);
  const extra = path.join(root, 'off-path-shims', bin);
  writeFileAtomic(active, script, { mode: 0o700 });
  // The updater refuses all repairs under HM_OFFLINE. Keep discovery confined to the fixture.
  delete env.HM_OFFLINE;
  const repair = await hm('repair', 'hermes', '--yes');
  env.HM_OFFLINE = '1';
  assert.ok(repair.repaired.some((h) => h.id === 'hermes' && h.ok));
  assert.equal(read(path.join(work, 'repair-marker')).trim(), 'repaired');
  writeFileAtomic(extra, script, { mode: 0o700 });
  const dedupe = await hm('dedupe', 'hermes', '--yes');
  assert.ok(dedupe.removed.length === 1 && !fs.existsSync(extra) && read(active) === script);

  const old = path.join(home, '.local', 'bin', 'claude.old');
  const unrelated = path.join(home, '.local', 'bin', 'unrelated.old');
  write(old, 'old');
  write(unrelated, 'keep');
  // clean scans its own fixed list of HOME and LOCALAPPDATA subdirectories.
  delete env.HM_DISABLE_HOST_DISCOVERY;
  const clean = await hm('clean', '--all', '--yes');
  env.HM_DISABLE_HOST_DISCOVERY = '1';
  assert.ok(clean.removedCount === 1 && !fs.existsSync(old) && read(unrelated) === 'keep');
}

async function diagnostics({ home, work, hmConfig, hm, text, privateOutput, secret }) {
  const sbom = await hm('sbom', '--no-desktop', '--out', 'qa.json');
  const repro = await hm('repro', 'capture', '--single-file', '--out', 'qa.hm-repro.json');
  for (const [result, file] of [[sbom, 'qa.json'], [repro, 'qa.hm-repro.json']]) {
    const bytes = read(path.join(work, file));
    privateOutput(bytes);
    assert.ok(result.componentCount > 0 && JSON.parse(bytes));
    assert.equal(result.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  }
  assert.ok(repro.configCount > 0);
  assert.ok(recordError(new Error('Diagnostic sample ' + secret), { enabled: true, configDir: hmConfig, source: 'cli' }).written);
  const bundle = await hm('doctor', 'export', '-o', 'bundle.json');
  assert.ok(bundle.redactionSelfCheck.passed);
  privateOutput(read(path.join(work, 'bundle.json')));
  const list = await hm('errors', 'list');
  assert.equal(list.shown, 1);
  const id = list.entries[0].id;
  assert.deepEqual((await hm('errors', 'dismiss', id)).dismissed, [id]);
  assert.equal((await hm('errors', 'list')).shown, 0);
  assert.equal((await hm('errors', 'list', '--all')).entries[0].state, 'dismissed');
  assert.ok((await hm('errors', 'clear', '--yes')).cleared);
  assert.equal((await hm('errors', 'list')).total, 0);
  assert.equal((await hm('errors', 'import', 'bundle.json', '--merge')).merge.added, 1);
  assert.equal((await hm('errors', 'list')).entries[0].id, id);
  assert.ok((await hm('log')).entries.some((e) => e.action === 'repair'));

  const message = { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 11, output_tokens: 13 } };
  write(path.join(home, '.claude', 'projects', 'sample', 'session.jsonl'),
    JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message }) + '\n');
  assert.ok((await hm('sessions')).some((s) => s.harnessId === 'claude'));
  assert.equal((await hm('usage')).totals.tokens.total, 24);
  assert.ok(Array.isArray((await hm('desktop')).apps));
  const ps = await hm('ps');
  assert.equal(ps.totalAiRamBytes, ps.activeProcesses.reduce((n, p) => n + p.ramBytes, 0));
  assert.match(await text(['completion', 'bash']), /workspace/);
  write(path.join(work, '.hm-workspace.json'), JSON.stringify({
    version: 1, default: 'local', layouts: { local: { panes: [{ position: 'main', command: 'shell' }] } },
  }));
  assert.ok((await hm('workspace', 'list')).layouts.some((l) => l.name === 'local' && l.origin === 'repo'));
  const plan = await hm('workspace', 'up', 'local', '--dry-run');
  assert.ok(plan.dryRun && plan.layout === 'local' && plan.panes[0].id === 'shell');
  assert.equal((await hm('telemetry', 'preview')).schemaVersion, 1);
  assert.equal((await hm('telemetry', 'off')).networkTransmission, false);
  assert.equal((await hm('telemetry', 'status')).enabled, false);
  const sync = await hm('data', 'sync', '--force');
  assert.equal(sync.offline, true);
  assert.equal(sync.source, 'bundled');
  const status = await hm('data', 'status');
  assert.equal(status.source, 'bundled');
  assert.match(status.sha256, /^[a-f0-9]{64}$/);
  assert.equal(status.sha256, sync.sha256);
}

export async function exerciseCommands(sandbox, runHm, privateOutput) {
  const { env, hmConfig } = sandbox;
  Object.assign(env, { HM_OFFLINE: '1', HM_DISABLE_HOST_DISCOVERY: '1' });
  write(path.join(hmConfig, 'config.json'), JSON.stringify({
    backup: { retention: { manual: 1 } }, detectDesktopApps: false, activityLogEnabled: true,
  }));
  const text = async (args, input) => {
    const result = await runHm(sandbox, args, input);
    const label = args.slice(0, 2).join(' ');
    privateOutput(result.stdout + '\n' + result.stderr);
    assert.equal(result.code, 0, label + ' exit');
    return result.stdout;
  };
  const hm = async (...args) => {
    const output = await text([...args, '--json']);
    let result;
    try {
      result = JSON.parse(output);
    } catch {
      throw new Error(args[0] + ' returned invalid JSON');
    }
    assert.notEqual(result.ok, false, args[0] + ' failed');
    return result;
  };
  const ctx = { ...sandbox, hm, text, privateOutput, secret: env.CONTEXT7_API_KEY };
  for (const phase of [backups, ecosystem, maintenance, diagnostics]) {
    await phase(ctx);
    console.log('  ok ' + phase.name);
  }
}
