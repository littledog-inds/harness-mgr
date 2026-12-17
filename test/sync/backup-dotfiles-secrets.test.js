// #643: structural secret masking in backup diffs (CLI/TUI/MCP), redacted backup export + import,
// and dotfiles status/link/protect against secret content in the dotfiles source tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { maskStructuredSecrets, redactStructuredConfigText } from '../../src/structured-redaction.js';
import * as backupMod from '../../src/backup.js';
import {
  getDotfilesStatus,
  linkDotfiles,
  protectDotfilesSource,
} from '../../src/dotfiles.js';
import { createDefaultToolHandlers, createMcpServer } from '../../src/mcp-server.js';
import { createBackupModalState, renderBackupModal } from '../../src/tui/backup.js';
import { stripAnsi } from '../../src/ansi.js';
import { buildRedactedUnifiedDiff } from '../../src/doctor-fixers.js';
import { rmTemp } from '../helpers/rm-temp.js';

const {
  createBackupSnapshot,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  exportBackupSnapshot,
  importBackupSnapshot,
  getBackupSnapshot,
  restoreBackupSnapshot,
} = backupMod;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const POSIX_ONLY = { skip: IS_WIN ? 'needs POSIX modes and sh hooks' : false };

// Opaque credentials: no vendor prefix and no secret-like key name, so only structure can find them.
const OPAQUE_A = ['a8f3c9e1', 'd2b74f60', '9e1d2b74', 'f60a8f3c'].join('');
const OPAQUE_B = ['Zq7Lm2Pw', 'X9vR4tKc', 'B6nY8sHd'].join('');
const OPAQUE_C = ['c0ffee11', '22334455', '66778899'].join('');
const GH_TOKEN = ['ghp', '1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZab'].join('_');

function createSandbox() {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-643-'));
  const root = fs.realpathSync.native ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config', 'harness-mgr');
  const backupDir = path.join(root, 'backups');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const xdgConfigHome = path.join(homeDir, '.config');
  const sourceDir = path.join(root, 'dotfiles-repo');
  for (const d of [homeDir, configDir, backupDir, appData, localAppData, xdgConfigHome, sourceDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const opts = { homeDir, configDir, backupDir, appData, localAppData, xdgConfigHome };
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfigHome,
    XDG_CACHE_HOME: path.join(root, 'cache'),
    HM_CONFIG_DIR: configDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    CI: '1',
  };
  delete env.HM_DOTFILES_DIR;
  delete env.TYPESAFE_API_KEY;
  return { root, homeDir, configDir, backupDir, sourceDir, opts, env, cleanup: () => rmTemp(root) };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runHm(args, sb) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: sb.root,
    env: sb.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 25_000,
  });
}

function assertNoOpaque(text, label) {
  for (const secret of [OPAQUE_A, OPAQUE_B, OPAQUE_C, GH_TOKEN]) {
    assert.equal(String(text).includes(secret), false, `${label} must not contain a credential`);
  }
}

/** Three MCP configs whose credentials sit under env/headers with non-secret names. */
function writeMcpConfigs(sb, generation) {
  const claude = writeFile(
    path.join(sb.homeDir, '.claude.json'),
    JSON.stringify(
      {
        mcpServers: {
          dd: { command: 'npx', env: { DD_SITE_ID: OPAQUE_A, REF: '${DD_KEY}' }, headers: { 'X-Tenant': OPAQUE_B } },
        },
        note: generation,
      },
      null,
      2
    ) + '\n'
  );
  const codex = writeFile(
    path.join(sb.homeDir, '.codex', 'config.toml'),
    `model = "${generation}"\n[mcp_servers.dd]\ncommand = "npx"\nenv = { DD_SITE_ID = "${OPAQUE_A}" }\n` +
      `http_headers.X-Tenant = "${OPAQUE_B}"\n[mcp_servers.dd.env]\nEXTRA = "${OPAQUE_C}"\n`
  );
  const yaml = writeFile(
    path.join(sb.homeDir, '.continue', 'config.yaml'),
    `name: ${generation}\nmcpServers:\n  - name: dd\n    env:\n      DD_SITE_ID: ${OPAQUE_A}\n    requestHeaders: {X-Tenant: "${OPAQUE_B}"}\n`
  );
  return [claude, codex, yaml];
}

test('#643 maskStructuredSecrets masks opaque env/header values in JSON, JSONC, TOML and YAML, keeps placeholders', () => {
  const json = maskStructuredSecrets(
    JSON.stringify({ mcpServers: { a: { env: { SITE: OPAQUE_A, REF: '${X}', EMPTY: '' }, headers: { 'X-Id': OPAQUE_B } } } }, null, 2),
    { filePath: 'settings.json' }
  );
  assertNoOpaque(json.text, 'json');
  assert.match(json.text, /"REF": "\$\{X\}"/);
  assert.equal(json.masked, 2);

  const jsonc = maskStructuredSecrets(`// note\n{ "env" /* c */ : { "A": "${OPAQUE_A}", }, }`, { filePath: 'opencode.jsonc' });
  assertNoOpaque(jsonc.text, 'jsonc');
  assert.match(jsonc.text, /^\/\/ note/, 'comments and layout stay');

  const broken = maskStructuredSecrets(`{ "env": { "A": "${OPAQUE_A}" `, { filePath: 'x.json' });
  assertNoOpaque(broken.text, 'unparseable json fails closed');

  const toml = maskStructuredSecrets(
    `[mcp_servers.a]\nenv = { A = "${OPAQUE_A}", R = "\${X}" }\nhttp_headers.X = "${OPAQUE_B}"\nargs = [\n  "keep",\n]\n` +
      `[mcp_servers.a.env]\nB = """\n${OPAQUE_C}\n"""\n[other]\nx = "keep"\n`,
    { filePath: 'config.toml' }
  );
  assertNoOpaque(toml.text, 'toml');
  assert.match(toml.text, /R = "\$\{X\}"/);
  assert.match(toml.text, /x = "keep"/);

  const yaml = maskStructuredSecrets(
    `servers:\n  - env:\n      A: ${OPAQUE_A}\n    headers: {X: "${OPAQUE_B}"}\n    name: keep\nenv:\n- B=${OPAQUE_C}\n- R=$X\nlast: keep\n`,
    { filePath: 'config.yaml' }
  );
  assertNoOpaque(yaml.text, 'yaml');
  assert.match(yaml.text, /name: keep/);
  assert.match(yaml.text, /R=\$X/);
  assert.match(yaml.text, /last: keep/);

  assert.equal(redactStructuredConfigText(`token: ${GH_TOKEN}\n`, { filePath: 'a.yaml' }).includes(GH_TOKEN), false);
});

test('#643 doctor fix previews share the structural masker', () => {
  const before = JSON.stringify({ env: { SITE: OPAQUE_A } }, null, 2);
  const after = JSON.stringify({ env: { SITE: OPAQUE_B }, extra: true }, null, 2);
  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/x/settings.json' });
  assertNoOpaque(JSON.stringify(preview), 'doctor preview');
});

test('#643 backup diff never shows opaque MCP keys in CLI, TUI or MCP output', async () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'old');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    assert.equal(snap.ok, true, snap.error);
    writeMcpConfigs(sb, 'new');
    // Change the credential too, so the diff has a changed secret line on both sides.
    writeFile(targets[0], fs.readFileSync(targets[0], 'utf8').replace(OPAQUE_A, OPAQUE_C));

    const core = diffBackupSnapshot(snap.snapshot.id, null, sb.opts);
    assert.equal(core.ok, true);
    assert.equal(core.files.length, 3);
    const coreText = JSON.stringify(core);
    assertNoOpaque(coreText, 'core diff');
    assert.match(coreText, /old/);
    assert.match(coreText, /new/);

    // CLI (#645: diff exits 1 when files differ)
    const cli = runHm(['backup', 'diff', snap.snapshot.id, '--json'], sb);
    assert.equal(cli.status, 1, cli.stderr);
    assertNoOpaque(cli.stdout + cli.stderr, 'CLI diff');
    const human = runHm(['backup', 'diff', snap.snapshot.id], sb);
    assertNoOpaque(human.stdout + human.stderr, 'CLI human diff');

    // TUI: the Backup modal renders the async diff result.
    const tuiRes = await diffBackupSnapshotAsync(snap.snapshot.id, targets[0], sb.opts);
    const bm = createBackupModalState({ snapshots: [] });
    bm.view = 'diff';
    bm.diffTitle = '.claude.json';
    bm.diffLines = tuiRes.files[0].unifiedLines;
    const frame = stripAnsi(renderBackupModal(bm, 140, 40).lines.join('\n'));
    assert.match(frame, /"note": "new"/, 'the diff lines are rendered');
    assertNoOpaque(frame, 'TUI diff frame');
    assertNoOpaque(JSON.stringify(tuiRes), 'TUI diff result');

    // MCP hm_backup_diff
    const backup = {
      isValidSnapshotId: backupMod.isValidSnapshotId,
      getBackupStoreDir: () => backupMod.getBackupStoreDir(sb.opts),
      diffBackupSnapshotAsync: (id, t, o) => backupMod.diffBackupSnapshotAsync(id, t, { ...o, ...sb.opts }),
    };
    const modules = { backup, platform: { getConfigDir: () => sb.configDir, getLegacyConfigDir: () => path.join(sb.root, 'none') } };
    const handlers = createDefaultToolHandlers({
      loadModule: async (key) => modules[key],
      loadConfig: () => ({ customHarnesses: [] }),
      getCwd: () => REPO_ROOT,
    });
    const server = createMcpServer({ toolHandlers: handlers, homeDir: sb.homeDir });
    const mcp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'hm_backup_diff', arguments: { id: snap.snapshot.id } },
    });
    assert.equal(mcp.result.isError, false, JSON.stringify(mcp.result));
    assert.equal(mcp.result.structuredContent.returnedFiles, 3);
    assertNoOpaque(JSON.stringify(mcp), 'MCP diff');
  } finally {
    sb.cleanup();
  }
});

test('#643 backup export --redact masks secrets and home paths; plain export warns and stays owner-only', () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'gen');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    assert.equal(snap.ok, true);

    const redDir = path.join(sb.root, 'share');
    const red = exportBackupSnapshot(snap.snapshot.id, redDir, { ...sb.opts, redact: true });
    assert.equal(red.ok, true, red.error);
    assert.equal(red.redacted, true);
    assert.equal(red.warning, undefined);
    assert.equal(red.exported.length, 3);
    for (const item of red.exported) {
      const body = fs.readFileSync(item.exportedPath, 'utf8');
      assertNoOpaque(body, `redacted ${path.basename(item.exportedPath)}`);
      if (item.exportedPath.endsWith('.json')) JSON.parse(body);
    }
    const manifestText = fs.readFileSync(red.manifestPath, 'utf8');
    assert.equal(manifestText.includes(sb.homeDir), false, 'redacted manifest names no home directory');
    assert.equal(JSON.parse(manifestText).export.redacted, true);

    const plainDir = path.join(sb.root, 'plain');
    const plain = exportBackupSnapshot(snap.snapshot.id, plainDir, sb.opts);
    assert.equal(plain.ok, true);
    assert.equal(plain.redacted, false);
    assert.match(plain.warning, /unredacted plaintext/);
    if (!IS_WIN) {
      for (const item of plain.exported) assert.equal(fs.statSync(item.exportedPath).mode & 0o077, 0, 'owner-only');
    }

    // CLI: the plaintext warning reaches stderr even with --json; --redact is rejected elsewhere.
    const cliPlain = runHm(['backup', 'export', snap.snapshot.id, path.join(sb.root, 'cli-plain'), '--json'], sb);
    assert.equal(cliPlain.status, 0, cliPlain.stderr);
    assert.match(cliPlain.stderr, /unredacted plaintext/);
    assert.equal(JSON.parse(cliPlain.stdout).redacted, false);
    const cliRed = runHm(['backup', 'export', snap.snapshot.id, path.join(sb.root, 'cli-red'), '--redact', '--json'], sb);
    assert.equal(cliRed.status, 0, cliRed.stderr);
    assert.equal(JSON.parse(cliRed.stdout).redacted, true);
    assert.doesNotMatch(cliRed.stderr, /unredacted/);
    const misuse = runHm(['backup', 'list', '--redact'], sb);
    assert.equal(misuse.status, 2);
  } finally {
    sb.cleanup();
  }
});

test('#643 backup import ingests an export as a snapshot and refuses redacted, tampered or symlinked input', () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'orig');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    const plainDir = path.join(sb.root, 'plain');
    assert.equal(exportBackupSnapshot(snap.snapshot.id, plainDir, sb.opts).ok, true);

    const imp = importBackupSnapshot(plainDir, sb.opts);
    assert.equal(imp.ok, true, imp.error);
    assert.equal(imp.imported.length, 3);
    assert.equal(imp.importedFrom, snap.snapshot.id);
    const got = getBackupSnapshot(imp.snapshotId, sb.opts);
    assert.equal(got.ok, true);
    assert.equal(got.snapshot.trigger, 'manual');

    // The imported snapshot restores the original bytes.
    writeMcpConfigs(sb, 'changed');
    const restored = restoreBackupSnapshot(imp.snapshotId, sb.opts);
    assert.equal(restored.ok, true, restored.error);
    assert.match(fs.readFileSync(targets[0], 'utf8'), /"note": "orig"/);

    // Redacted export: refused.
    const redDir = path.join(sb.root, 'red');
    exportBackupSnapshot(snap.snapshot.id, redDir, { ...sb.opts, redact: true });
    const redImp = importBackupSnapshot(redDir, sb.opts);
    assert.equal(redImp.ok, false);
    assert.equal(redImp.code, 'EREDACTED');

    // Tampered file: refused, no snapshot added.
    const before = backupMod.listBackupSnapshots(sb.opts).snapshots.length;
    const tampered = path.join(sb.root, 'tampered');
    fs.cpSync(plainDir, tampered, { recursive: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(tampered, 'manifest.json'), 'utf8'));
    const victim = path.join(tampered, manifest.export.files[0].relPath);
    fs.appendFileSync(victim, '\n');
    const tImp = importBackupSnapshot(tampered, sb.opts);
    assert.equal(tImp.ok, false);
    assert.equal(tImp.code, 'ECORRUPT');
    assert.equal(backupMod.listBackupSnapshots(sb.opts).snapshots.length, before);

    // A crafted entry outside the backup roots is skipped, never ingested.
    const crafted = path.join(sb.root, 'crafted');
    fs.cpSync(plainDir, crafted, { recursive: true });
    const cm = JSON.parse(fs.readFileSync(path.join(crafted, 'manifest.json'), 'utf8'));
    const outside = path.join(sb.root, 'outside', 'evil.json');
    cm.entries[0].path = outside;
    cm.export.files[0].path = outside;
    fs.writeFileSync(path.join(crafted, 'manifest.json'), JSON.stringify(cm));
    const cImp = importBackupSnapshot(crafted, sb.opts);
    assert.equal(cImp.ok, true, cImp.error);
    assert.equal(cImp.imported.length, 2);
    assert.ok(cImp.skipped.some((s) => s.path === outside));

    // Traversal in relPath: refused.
    manifest.export.files[0].relPath = '../outside/x.json';
    fs.writeFileSync(path.join(tampered, 'manifest.json'), JSON.stringify(manifest));
    assert.equal(importBackupSnapshot(tampered, sb.opts).code, 'EACCES');

    // CLI round trip.
    // Nothing importable: refused, no empty snapshot.
    const empty = path.join(sb.root, 'empty');
    fs.cpSync(crafted, empty, { recursive: true });
    const em = JSON.parse(fs.readFileSync(path.join(empty, 'manifest.json'), 'utf8'));
    em.entries.forEach((e, i) => {
      e.path = path.join(sb.root, 'outside', `e${i}.json`);
      em.export.files[i].path = e.path;
    });
    fs.writeFileSync(path.join(empty, 'manifest.json'), JSON.stringify(em));
    const countBefore = backupMod.listBackupSnapshots(sb.opts).snapshots.length;
    assert.equal(importBackupSnapshot(empty, sb.opts).code, 'ENOTHING');
    assert.equal(backupMod.listBackupSnapshots(sb.opts).snapshots.length, countBefore);

    const cli = runHm(['backup', 'import', plainDir, '--json'], sb);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).imported.length, 3);
  } finally {
    sb.cleanup();
  }
});

test('#643 backup import refuses a symlinked exported file', POSIX_ONLY, () => {
  const sb = createSandbox();
  try {
    const targets = writeMcpConfigs(sb, 'orig');
    const snap = createBackupSnapshot({ ...sb.opts, trigger: 'manual', targets });
    const dir = path.join(sb.root, 'plain');
    exportBackupSnapshot(snap.snapshot.id, dir, sb.opts);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const victim = path.join(dir, manifest.export.files[0].relPath);
    const copy = path.join(sb.root, 'elsewhere.json');
    fs.renameSync(victim, copy);
    fs.symlinkSync(copy, victim);
    const res = importBackupSnapshot(dir, sb.opts);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EACCES');
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles status flags secret content written through a link, and --fail-on-secrets exits 1', async () => {
  const sb = createSandbox();
  try {
    const src = writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), '{\n  "model": "opus"\n}\n');
    const link = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: false });
    assert.equal(link.ok, true, `${link.error || ''}: ${JSON.stringify(link.errors || [])}`);
    // A harness writes a token through the linked path (or straight into the source copy).
    writeFile(src, JSON.stringify({ model: 'opus', env: { GITHUB_TOKEN: GH_TOKEN } }, null, 2) + '\n');

    {
      const status = await getDotfilesStatus({ ...sb.opts, sourceDir: sb.sourceDir });
      assert.equal(status.ok, true);
      assert.equal(status.summary.secretContent, 1);
      assert.deepEqual(status.secretContent.map((f) => f.relPath), ['.claude/settings.json']);
      const item = status.items.find((i) => i.repoKey === 'configs/claude/settings.json');
      assert.equal(item?.status, 'secret-content');
      assertNoOpaque(JSON.stringify(status), 'status payload');

      const cli = runHm(['dotfiles', 'status', '--source', sb.sourceDir, '--fail-on-secrets'], sb);
      assert.equal(cli.status, 1, cli.stdout + cli.stderr);
      assert.match(cli.stderr, /plaintext secrets/);
      assertNoOpaque(cli.stdout + cli.stderr, 'status CLI');
      const plain = runHm(['dotfiles', 'status', '--source', sb.sourceDir], sb);
      assert.equal(plain.status, 0);
    }
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles link refuses to replace a live config whose secrets the redacted copy would drop', () => {
  const sb = createSandbox();
  try {
    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: '[REDACTED]' } }, null, 2) + '\n');
    const live = writeFile(path.join(sb.homeDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: GH_TOKEN } }, null, 2) + '\n');
    for (const dryRun of [true, false]) {
      const res = linkDotfiles(sb.sourceDir, { ...sb.opts, dryRun });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'ESECRETLOSS');
      assert.equal(res.errors[0].error, 'would-drop-live-secrets');
      assertNoOpaque(JSON.stringify(res), 'link result');
    }
    const entry = fs.readdirSync(path.dirname(live), { withFileTypes: true }).find((e) => e.name === 'settings.json');
    assert.equal(entry.isSymbolicLink(), false);
    assert.match(fs.readFileSync(live, 'utf8'), new RegExp(GH_TOKEN));

    // A live config without secrets links normally.
    writeFile(live, '{}\n');
    assert.equal(linkDotfiles(sb.sourceDir, sb.opts).ok, true);
  } finally {
    sb.cleanup();
  }
});

test('#643 dotfiles protect writes an idempotent .gitignore block and a pre-commit hook, never a foreign hook', () => {
  const sb = createSandbox();
  try {
    writeFile(path.join(sb.sourceDir, '.gitignore'), 'node_modules/\n');
    const dry = protectDotfilesSource(sb.sourceDir, { ...sb.opts, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.actions[0].action, 'update');
    assert.equal(fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8'), 'node_modules/\n');

    const first = protectDotfilesSource(sb.sourceDir, sb.opts);
    assert.equal(first.ok, true);
    const gi = fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8');
    assert.match(gi, /^node_modules\/\n\n# >>> hm dotfiles protect >>>/);
    assert.match(gi, /^\.env$/m);
    assert.match(gi, /^\*credentials\*$/m);
    const again = protectDotfilesSource(sb.sourceDir, sb.opts);
    assert.equal(again.actions[0].action, 'unchanged');
    assert.equal(fs.readFileSync(path.join(sb.sourceDir, '.gitignore'), 'utf8'), gi);

    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(sb.root, 'gitconfig-empty'), GIT_CONFIG_NOSYSTEM: '1' };
    writeFile(gitEnv.GIT_CONFIG_GLOBAL, '');
    const noGit = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(noGit.code, 'ENOGIT');

    const init = spawnSync('git', ['init', '-q'], { cwd: sb.sourceDir, env: gitEnv, encoding: 'utf8', shell: false, windowsHide: true });
    if (init.status !== 0) return; // no git on this host: the hook cannot run anyway
    const hooked = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(hooked.ok, true, hooked.error);
    const hookPath = path.join(sb.sourceDir, '.git', 'hooks', 'pre-commit');
    const hook = fs.readFileSync(hookPath, 'utf8');
    assert.match(hook, /hm dotfiles status --source "\$top" --fail-on-secrets/);
    if (!IS_WIN) assert.equal(fs.statSync(hookPath).mode & 0o777, 0o700);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).actions[1].action, 'unchanged');

    fs.writeFileSync(hookPath, '#!/bin/sh\necho mine\n');
    const foreign = protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv });
    assert.equal(foreign.code, 'EEXIST');
    assert.equal(fs.readFileSync(hookPath, 'utf8'), '#!/bin/sh\necho mine\n');

    const cli = runHm(['dotfiles', 'protect', '--source', sb.sourceDir, '--dry-run', '--json'], sb);
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(JSON.parse(cli.stdout).actions[0].kind, 'gitignore');
    const misuse = runHm(['dotfiles', 'status', '--source', sb.sourceDir, '--hook'], sb);
    assert.equal(misuse.status, 2);
  } finally {
    sb.cleanup();
  }
});

test('#643 the installed pre-commit hook blocks a commit while the source holds secrets', POSIX_ONLY, () => {
  const git = spawnSync('git', ['--version'], { encoding: 'utf8', shell: false });
  if (git.status !== 0) return;
  const sb = createSandbox();
  try {
    const gitEnv = { ...sb.env, GIT_CONFIG_GLOBAL: path.join(sb.root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
    const runGit = (...args) =>
      spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.hooksPath=.git/hooks', ...args], {
        cwd: sb.sourceDir,
        env: gitEnv,
        encoding: 'utf8',
        shell: false,
      });
    writeFile(gitEnv.GIT_CONFIG_GLOBAL, '');
    assert.equal(runGit('init', '-q').status, 0);
    // A core.hooksPath elsewhere means .git/hooks never runs: protect refuses instead of writing a dead hook.
    assert.equal(runGit('config', 'core.hooksPath', 'custom-hooks').status, 0);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).code, 'EHOOKSPATH');
    assert.equal(runGit('config', '--unset', 'core.hooksPath').status, 0);
    assert.equal(protectDotfilesSource(sb.sourceDir, { ...sb.opts, hook: true, gitEnv }).ok, true);
    // Put a stub `hm` first on PATH that runs this checkout's CLI.
    const binDir = path.join(sb.root, 'bin');
    writeFile(path.join(binDir, 'hm'), `#!/bin/sh\nexec "${process.execPath}" "${HM_BIN}" "$@"\n`);
    fs.chmodSync(path.join(binDir, 'hm'), 0o700);
    gitEnv.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;

    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), JSON.stringify({ env: { GITHUB_TOKEN: GH_TOKEN } }) + '\n');
    runGit('add', '-A');
    const blocked = runGit('commit', '-q', '-m', 'leak');
    assert.notEqual(blocked.status, 0, 'commit with a secret is blocked');
    assert.match(blocked.stderr, /plaintext secrets/);

    writeFile(path.join(sb.sourceDir, '.claude', 'settings.json'), '{"model":"opus"}\n');
    runGit('add', '-A');
    const ok = runGit('commit', '-q', '-m', 'clean');
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    sb.cleanup();
  }
});
