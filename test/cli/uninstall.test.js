// #614: `hm uninstall <id>` / `hm remove <id>` for catalog MCP servers, skills, utilities and LSPs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { applyMcpUninstallPlan, catalogMcpNames, planMcpUninstall } from '../../src/mcp-install.js';
import {
  applySkillUninstallPlan,
  installedSkillNamesForEntry,
  isSafeSkillName,
  normalizeSkillSource,
  planSkillUninstall,
  publicSkillPlan,
} from '../../src/skill-uninstall.js';
import { buildUtilityUninstallAction } from '../../src/utilities.js';
import { applyUninstall, planUninstall, publicUninstallPlan, runUninstall, uninstallKindOf, uninstallRefusal } from '../../src/uninstall.js';
import { cmdUninstall } from '../../src/cli/uninstall.js';
import { createCliContext, parseCliArgs, findCommandSpec, VALUE_FLAG_MAP } from '../../src/cli/shared.js';
import { ACTIVITY_ACTIONS } from '../../src/activity-log.js';
import { GUARDED_SERVICES } from '../../src/remote/capability.js';
import { resolveTuiUninstallTarget, createUninstallActions } from '../../src/tui/actions/uninstall.js';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
const CTX7 = { ...RAW_REGISTRY.mcps.find((m) => m.id === 'mcp-context7'), discoverKind: 'mcp' };
const IS_WIN = process.platform === 'win32';

function tmpHome(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-614-')));
  t.after(() => rmTemp(dir));
  return dir;
}
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file) => fs.readFileSync(file, 'utf8');
const exists = (p) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const link = (target, at) => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, IS_WIN ? 'junction' : 'dir');
};
const statusOf = (res) => Object.fromEntries(res.targets.map((t) => [t.id, t.status]));
const recordSnapshot = (calls) => async (paths) => (calls.push(paths), 'snap-614');

/** Harness configs with context7 (and its alias) next to unrelated servers and settings. */
function seedMcpHome(home) {
  put(path.join(home, '.claude.json'), JSON.stringify({ theme: 'dark', mcpServers: { context7: { command: 'context7-mcp', args: [] }, keep: { command: 'keep-mcp' } } }, null, 2));
  put(path.join(home, '.codex', 'config.toml'), 'model = "o3"\n\n[mcp_servers.context7]\ncommand = "context7-mcp"\nargs = []\n\n[mcp_servers.keep]\ncommand = "keep-mcp"\n');
  put(path.join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { 'context7-mcp': { command: 'context7-mcp' } } }, null, 2));
  put(path.join(home, '.gemini', 'settings.json'), JSON.stringify({ mcpServers: { keep: { command: 'keep-mcp' } } }, null, 2));
}

// ── 1. MCP de-registration (JSON + TOML) ─────────────────────────────────────

test('catalogMcpNames: server name plus aliases, lower-cased, unsafe names dropped', () => {
  assert.deepEqual([...catalogMcpNames(CTX7)].sort(), ['context7', 'context7-mcp']);
  assert.deepEqual([...catalogMcpNames({ mcpNames: ['../x', 'ok', '__proto__'] })], ['ok']);
});

test('MCP uninstall removes the server and its alias from JSON and TOML configs, keeps everything else', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const plan = planMcpUninstall(CTX7, { homeDir: home });
  assert.deepEqual(statusOf(plan), { claude: 'remove', codex: 'remove', gemini: 'absent', agy: 'absent', cursor: 'remove', opencode: 'absent' });
  const calls = [];
  const res = await applyMcpUninstallPlan(plan, { snapshot: recordSnapshot(calls), homeDir: home });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap-614');
  assert.equal(calls.length, 1, 'one backup before the first write');
  assert.deepEqual(calls[0].map((p) => path.relative(home, p)).sort(), ['.claude.json', path.join('.codex', 'config.toml'), path.join('.cursor', 'mcp.json')].sort());
  const claude = JSON.parse(read(path.join(home, '.claude.json')));
  assert.equal(claude.theme, 'dark');
  assert.deepEqual(Object.keys(claude.mcpServers), ['keep']);
  const toml = read(path.join(home, '.codex', 'config.toml'));
  assert.match(toml, /model = "o3"/);
  assert.match(toml, /\[mcp_servers\.keep\]/);
  assert.doesNotMatch(toml, /context7/);
  assert.deepEqual(JSON.parse(read(path.join(home, '.cursor', 'mcp.json'))).mcpServers, {});
  if (!IS_WIN) assert.equal(fs.statSync(path.join(home, '.claude.json')).mode & 0o777, 0o600);
  for (const tgt of res.targets) assert.ok(!JSON.stringify(tgt).includes(home), 'no home path in output');
});

test('MCP uninstall --harnesses limits the targets; a JSONC config with comments is an error and stays unchanged', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const commented = '{\n  // mine\n  "mcpServers": { "context7": { "command": "context7-mcp" } }\n}\n';
  put(path.join(home, '.cursor', 'mcp.json'), commented);
  const plan = planMcpUninstall(CTX7, { homeDir: home, harnessIds: ['codex', 'cursor'] });
  assert.deepEqual(statusOf(plan), { codex: 'remove', cursor: 'error' });
  const res = await applyMcpUninstallPlan(plan, { snapshot: async () => 'id', homeDir: home });
  assert.equal(res.ok, false);
  assert.equal(read(path.join(home, '.cursor', 'mcp.json')), commented);
  assert.match(read(path.join(home, '.claude.json')), /context7/, 'claude was not selected');
});

test('a failed backup aborts before any MCP config changes', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const before = read(path.join(home, '.claude.json'));
  const plan = planMcpUninstall(CTX7, { homeDir: home });
  await assert.rejects(applyMcpUninstallPlan(plan, { snapshot: async () => { throw Object.assign(new Error('no'), { code: 'PRE_BACKUP_FAILED' }); }, homeDir: home }), /no/);
  assert.equal(read(path.join(home, '.claude.json')), before);
});

test('planUninstall keeps an MCP package that other harnesses still start, and with --keep-package', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const pkgOpts = { homeDir: home, resolveCommand: () => '/usr/local/lib/node_modules/x/bin/context7-mcp', classify: () => 'npm' };
  const partial = await planUninstall(CTX7, { ...pkgOpts, harnessIds: ['codex'] });
  assert.equal(partial.package.status, 'kept');
  assert.match(partial.package.reason, /claude/);
  const kept = await planUninstall(CTX7, { ...pkgOpts, keepPackage: true });
  assert.equal(kept.package.reason, 'kept (--keep-package)');
  const all = await planUninstall(CTX7, pkgOpts);
  assert.equal(all.package.status, 'uninstall');
  assert.deepEqual(all.package.action.args, ['uninstall', '-g', '@upstash/context7-mcp']);
});

// ── 2. Skills: canonical dir + links + lock file ─────────────────────────────

function seedSkillHome(home) {
  const canonical = path.join(home, '.agents', 'skills', 'foo');
  put(path.join(canonical, 'SKILL.md'), '---\nname: foo\n---\n');
  put(path.join(canonical, 'nested', 'ref.md'), 'x');
  put(path.join(home, '.agents', 'skills', 'bar', 'SKILL.md'), '---\nname: bar\n---\n');
  link(canonical, path.join(home, '.claude', 'skills', 'foo'));
  link(canonical, path.join(home, '.gemini', 'antigravity', 'skills', 'foo'));
  put(path.join(home, '.codex', 'skills', 'foo', 'SKILL.md'), 'a separate copy');
  const elsewhere = path.join(home, 'elsewhere', 'foo');
  put(path.join(elsewhere, 'SKILL.md'), 'other');
  link(elsewhere, path.join(home, '.cursor', 'skills', 'foo'));
  const lock = {
    version: 3,
    skills: {
      foo: { source: 'owner/pack', sourceType: 'github', sourceUrl: 'https://github.com/owner/pack.git' },
      bar: { source: 'other/repo' },
    },
    dismissed: { keep: true },
  };
  put(path.join(home, '.agents', '.skill-lock.json'), `${JSON.stringify(lock, null, 2)}\n`);
  return canonical;
}

test('skill names: lock entries from the pack repo plus listed skillIds that exist', (t) => {
  const home = tmpHome(t);
  seedSkillHome(home);
  assert.equal(normalizeSkillSource('https://github.com/Owner/Pack.git'), 'owner/pack');
  assert.deepEqual(installedSkillNamesForEntry({ skillRepo: 'owner/pack', skillIds: ['bar', 'missing'] }, { homeDir: home }).sort(), ['bar', 'foo']);
});

test('skill uninstall removes the canonical dir, its links and the lock entry; keeps copies and foreign links', async (t) => {
  const home = tmpHome(t);
  const canonical = seedSkillHome(home);
  const plan = planSkillUninstall(['foo'], { homeDir: home });
  const pub = publicSkillPlan(plan);
  assert.equal(pub.skills[0].canonical, '~/.agents/skills/foo');
  assert.deepEqual(pub.skills[0].links.map((l) => l.harness).sort(), ['antigravity', 'claude']);
  assert.deepEqual(pub.skills[0].kept.map((k) => k.harness).sort(), ['codex', 'cursor']);
  assert.ok(!JSON.stringify(pub).includes(home), 'paths are ~/');
  const calls = [];
  const res = await applySkillUninstallPlan(plan, { snapshot: recordSnapshot(calls) });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(canonical) && calls[0].includes(path.join(home, '.agents', '.skill-lock.json')));
  assert.equal(exists(canonical), false);
  assert.equal(exists(path.join(home, '.claude', 'skills', 'foo')), false, 'no dangling link left');
  assert.equal(exists(path.join(home, '.gemini', 'antigravity', 'skills', 'foo')), false);
  assert.equal(exists(path.join(home, '.codex', 'skills', 'foo', 'SKILL.md')), true, 'separate copy kept');
  assert.equal(exists(path.join(home, '.cursor', 'skills', 'foo')), true, 'foreign link kept');
  assert.equal(exists(path.join(home, 'elsewhere', 'foo', 'SKILL.md')), true);
  assert.equal(exists(path.join(home, '.agents', 'skills', 'bar', 'SKILL.md')), true, 'other skills untouched');
  const lock = JSON.parse(read(path.join(home, '.agents', '.skill-lock.json')));
  assert.deepEqual(Object.keys(lock.skills), ['bar']);
  assert.deepEqual(lock.dismissed, { keep: true });
  if (!IS_WIN) assert.equal(fs.statSync(path.join(home, '.agents', '.skill-lock.json')).mode & 0o777, 0o600);
});

test('a skill tree that changes after the backup is kept, with its lock entry', async (t) => {
  const home = tmpHome(t);
  const canonical = seedSkillHome(home);
  const plan = planSkillUninstall(['foo'], { homeDir: home });
  const res = await applySkillUninstallPlan(plan, {
    snapshot: async () => {
      fs.writeFileSync(path.join(canonical, 'added-later.md'), 'new');
      return 'snap';
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.errors.map((e) => e.reason).join(' '), /changed after the backup/);
  assert.equal(exists(path.join(canonical, 'added-later.md')), true);
  assert.ok(JSON.parse(read(path.join(home, '.agents', '.skill-lock.json'))).skills.foo, 'lock entry kept');
});

test('unsafe skill names are refused: traversal, separators, hidden names', (t) => {
  for (const bad of ['..', '../x', 'a/b', 'a\\b', '.hidden', '', 'a..b', 'C:x']) assert.equal(isSafeSkillName(bad), false, bad);
  assert.equal(isSafeSkillName('test-driven-development'), true);
  const home = tmpHome(t);
  put(path.join(home, 'victim', 'SKILL.md'), 'x');
  const plan = planSkillUninstall(['../../victim'], { homeDir: home });
  assert.equal(plan.skills.length, 0);
});

// ── 3. Utility / LSP package routing ─────────────────────────────────────────

test('buildUtilityUninstallAction routes to the owning package manager, never an OS package', () => {
  const npmItem = { npmPkg: '@tokenade/cli', install: { cmd: 'npm', args: ['install', '-g', '@tokenade/cli'] } };
  assert.deepEqual(buildUtilityUninstallAction(npmItem, 'npm').args, ['uninstall', '-g', '@tokenade/cli']);
  const npmLatest = { install: { cmd: 'npm', args: ['install', '-g', '@scope/tool@latest'] } };
  assert.deepEqual(buildUtilityUninstallAction(npmLatest, 'npm').args, ['uninstall', '-g', '@scope/tool']);
  const uv = { install: { cmd: 'uv', args: ['tool', 'install', 'basedpyright'] } };
  assert.deepEqual(buildUtilityUninstallAction(uv, 'uv').args, ['tool', 'uninstall', 'basedpyright']);
  const cargo = { install: { cmd: 'cargo', args: ['install', 'ripgrep', '--locked'] } };
  assert.deepEqual(buildUtilityUninstallAction(cargo, 'cargo').args, ['uninstall', 'ripgrep']);
  const rustup = { install: { cmd: 'rustup', args: ['component', 'add', 'rust-analyzer'] } };
  assert.deepEqual(buildUtilityUninstallAction(rustup, 'cargo').args, ['component', 'remove', 'rust-analyzer']);
  const winget = { installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'] } };
  assert.deepEqual(buildUtilityUninstallAction(winget, 'winget', { platform: 'win32' }).args, ['uninstall', '--id', 'BurntSushi.ripgrep.MSVC', '-e']);
  assert.equal(buildUtilityUninstallAction(winget, 'winget', { platform: 'linux' }), null);
  const brew = buildUtilityUninstallAction({ checkCmd: 'rg', installMac: { cmd: 'brew', args: ['install', 'ripgrep'] } }, 'brew', {
    platform: 'darwin',
    activePath: '/opt/homebrew/bin/rg',
    realpathSync: () => '/opt/homebrew/Cellar/ripgrep/14.1.0/bin/rg',
  });
  assert.deepEqual(brew, { cmd: '/opt/homebrew/bin/brew', args: ['uninstall', 'ripgrep'], label: 'brew uninstall ripgrep' });
  assert.equal(buildUtilityUninstallAction({ install: { cmd: 'go', args: ['install', 'x.dev/y@latest'] } }, 'go'), null);
  for (const src of ['apt', 'system', 'PATH', 'user-bin', 'bundled (claude)', null]) assert.equal(buildUtilityUninstallAction(npmItem, src), null, String(src));
});

test('applyUninstall runs the package manager resolved outside the checkout, without a shell, and checks the result', async () => {
  const runs = [];
  let gone = false;
  const plan = await planUninstall(
    { id: 'util-x', name: 'X', discoverKind: 'utility', checkCmd: 'xtool', npmPkg: 'xtool' },
    { resolveCommand: () => '/prefix/lib/node_modules/xtool/bin/xtool', classify: () => 'npm' }
  );
  assert.equal(plan.hasWork, true);
  const res = await applyUninstall(plan, {
    snapshot: async () => assert.fail('a package-only uninstall changes no config'),
    resolveCommandOutsideCheckout: (cmd) => ({ ok: true, path: `/safe/bin/${cmd}`, cwd: '/safe', env: { PATH: '/safe/bin' } }),
    runCommand: async (cmd, args, opts) => {
      runs.push({ cmd, args, cwd: opts.cwd, shell: opts.shell });
      gone = true;
      return { ok: true, code: 0 };
    },
    resolveCommand: () => (gone ? null : '/prefix/lib/node_modules/xtool/bin/xtool'),
  });
  assert.deepEqual(runs, [{ cmd: '/safe/bin/npm', args: ['uninstall', '-g', 'xtool'], cwd: '/safe', shell: undefined }]);
  assert.equal(res.ok, true);
  assert.equal(res.package.status, 'uninstalled');

  const refused = await applyUninstall(plan, {
    snapshot: async () => null,
    resolveCommandOutsideCheckout: () => ({ ok: false, error: 'Refused to run "npm" from inside the current project checkout.' }),
    runCommand: async () => assert.fail('must not run'),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.package.status, 'error');
});

test('an OS-managed utility is a manual uninstall', async () => {
  const plan = await planUninstall({ id: 'util-rg', name: 'rg', discoverKind: 'utility', checkCmd: 'rg' }, { resolveCommand: () => '/usr/bin/rg', classify: () => 'apt' });
  assert.equal(plan.hasWork, false);
  assert.equal(plan.package.status, 'manual');
  assert.match(plan.package.reason, /apt/);
});

// ── 4. Safety ────────────────────────────────────────────────────────────────

test('uninstall refuses hm itself and unknown kinds; harnesses and apps are handled since #637', () => {
  assert.match(uninstallRefusal({ id: 'hm', discoverKind: 'utility' }), /does not uninstall itself/);
  assert.match(uninstallRefusal({ id: 'util-x', discoverKind: 'utility', npmPkg: 'harness-mgr' }), /itself/);
  assert.equal(uninstallRefusal({ id: 'claude', _kind: 'cli' }), null);
  assert.equal(uninstallRefusal({ id: 'app-x', discoverKind: 'app' }), null);
  assert.match(uninstallRefusal({ id: 'theme-x', discoverKind: 'theme' }), /is a theme\. Use its own uninstaller/);
  assert.equal(uninstallRefusal(CTX7), null);
  assert.deepEqual(['mcp', 'skill', 'utility', 'lsp'].map((k) => uninstallKindOf({ discoverKind: k })), ['mcp', 'skill', 'utility', 'lsp']);
});

test('the CLI surface: spec, alias, flags, activity action, and the remote mutation gate', () => {
  const spec = findCommandSpec('remove');
  assert.equal(spec.name, 'uninstall');
  for (const f of ['--dry-run', '-n', '--yes', '-y', '--json', '--harnesses', '--keep-package', '--force', '-f']) assert.ok(spec.allowedFlags.includes(f), f);
  assert.ok(ACTIVITY_ACTIONS.includes('uninstall'));
  assert.ok(VALUE_FLAG_MAP.get('--action').values.includes('uninstall'));
  assert.ok(GUARDED_SERVICES.uninstallCatalogItem, 'remote input cannot uninstall');
});

// ── 5. CLI command ───────────────────────────────────────────────────────────

async function runCli(t, home, argv, deps = {}) {
  const saved = { HM_CONFIG_DIR: process.env.HM_CONFIG_DIR };
  process.env.HM_CONFIG_DIR = path.join(home, 'hm-config');
  const prevExit = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const err = [];
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  try {
    let thrown = null;
    try {
      await cmdUninstall(createCliContext(parseCliArgs(['uninstall', ...argv])), {
        homeDir: home,
        resolveTarget: async () => ({ item: CTX7 }),
        planOpts: { resolveCommand: () => null },
        snapshot: async () => 'snap-cli',
        canPromptInteractively: () => false,
        ...deps,
      });
    } catch (e) {
      thrown = e;
    }
    return { exitCode: process.exitCode, out: out.join('\n'), err: err.join('\n'), thrown };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
    if (saved.HM_CONFIG_DIR === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = saved.HM_CONFIG_DIR;
  }
}

test('hm uninstall --dry-run --json previews and writes nothing', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const before = read(path.join(home, '.claude.json'));
  const r = await runCli(t, home, ['mcp-context7', '--dry-run', '--json']);
  assert.equal(r.thrown, null);
  const json = JSON.parse(r.out);
  assert.equal(json.dryRun, true);
  assert.equal(json.kind, 'mcp');
  assert.deepEqual(json.mcp.harnesses.filter((h) => h.status === 'remove').map((h) => h.id).sort(), ['claude', 'codex', 'cursor']);
  assert.equal(json.package.status, 'not-found');
  assert.equal(read(path.join(home, '.claude.json')), before);
  assert.ok(!r.out.includes(home));
});

test('#756 hm uninstall finds the npm package for MCP and utility launchers in a custom prefix', (t) => {
  const home = tmpHome(t);
  const prefix = path.join(home, 'custom-prefix');
  const binDir = IS_WIN ? prefix : path.join(prefix, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const [id, cmd, pkg, key] of [
    ['mcp-context7', 'context7-mcp', '@upstash/context7-mcp', 'NPM_CONFIG_PREFIX'],
    ['util-ccusage', 'ccusage', 'ccusage', 'npm_config_prefix'],
  ]) {
    const modules = IS_WIN ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
    const entry = path.join(modules, pkg, 'cli.js');
    put(entry, '#!/usr/bin/env node\n');
    put(path.join(modules, pkg, 'package.json'), JSON.stringify({ name: pkg, bin: { [cmd]: 'cli.js' } }));
    if (IS_WIN) {
      put(path.join(binDir, cmd + '.cmd'), `node "%~dp0\\${path.relative(prefix, entry)}" %*\r\n`);
    } else {
      fs.chmodSync(entry, 0o700);
      fs.symlinkSync(entry, path.join(binDir, cmd));
    }
    const env = {
      HOME: home, USERPROFILE: home, HM_CONFIG_DIR: path.join(home, 'hm-config'), HM_OFFLINE: '1',
      HM_NO_AUTO_BACKUP: '1',
      PATH: binDir, PATHEXT: '.EXE;.CMD', [key]: prefix, ...(IS_WIN ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const result = spawnSync(process.execPath, [BIN, 'uninstall', id, '--dry-run', '--json'], { env, encoding: 'utf8', shell: false });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout).package;
    assert.equal(plan.source, 'npm');
    assert.equal(plan.command, `npm uninstall -g ${pkg}`);
  }
});

test('hm uninstall needs --yes without a terminal, and under --json or --no-input (exit 2)', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  for (const argv of [['mcp-context7'], ['mcp-context7', '--json'], ['mcp-context7', '--no-input']]) {
    const r = await runCli(t, home, argv);
    assert.equal(r.thrown?.exitCode, 2, argv.join(' '));
    assert.match(r.thrown.code, /CONFIRMATION_REQUIRED|INTERACTION_DISABLED/);
  }
  assert.match(read(path.join(home, '.claude.json')), /context7/);
});

test('hm uninstall --yes --json de-registers after the backup and reports it', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const snaps = [];
  const r = await runCli(t, home, ['mcp-context7', '--yes', '--json'], { snapshot: async (p) => (snaps.push(p), 'snap-cli') });
  assert.equal(r.thrown, null, r.thrown?.message);
  assert.equal(r.exitCode, 0);
  const json = JSON.parse(r.out);
  assert.equal(json.ok, true);
  assert.equal(json.backupId, 'snap-cli');
  assert.equal(snaps.length, 1);
  assert.deepEqual(json.mcp.harnesses.filter((h) => h.status === 'removed').map((h) => h.id).sort(), ['claude', 'codex', 'cursor']);
  assert.doesNotMatch(read(path.join(home, '.claude.json')), /context7/);
});

test('hm uninstall: usage and runtime errors', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const util = { id: 'util-x', name: 'X', discoverKind: 'utility', checkCmd: 'x' };
  const cases = [
    [['util-x', '--keep-package', '-n'], { resolveTarget: async () => ({ item: util }) }, 2, 'INVALID_OPTION'],
    [['mcp-context7', '--harnesses', 'nope', '-n'], {}, 2, 'INVALID_OPTION'],
    [['theme-x', '-n'], { resolveTarget: async () => ({ item: { id: 'theme-x', discoverKind: 'theme' } }) }, 1, 'UNINSTALL_REFUSED'],
    [['util-x', '-n'], { resolveTarget: async () => ({ item: util }) }, 1, 'NOT_INSTALLED'],
    [['util-x', '-n'], { resolveTarget: async () => ({ item: util }), planOpts: { resolveCommand: () => '/usr/bin/x', classify: () => 'apt' } }, 1, 'MANUAL_UNINSTALL'],
  ];
  for (const [argv, deps, exitCode, code] of cases) {
    const r = await runCli(t, home, argv, deps);
    assert.equal(r.thrown?.exitCode, exitCode, argv.join(' '));
    assert.equal(r.thrown?.code, code, argv.join(' '));
  }
});

test('hm remove <skill-dir> via the child CLI: alias, real backup, no dangling links (#259)', (t) => {
  const home = tmpHome(t);
  const canonical = seedSkillHome(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: path.join(home, 'hm-config'), HM_NO_PATH_CHECK: '1', NO_COLOR: '1' };
  delete env.HM_BACKUP_DIR;
  const preview = spawnSync(process.execPath, [BIN, 'remove', 'foo', '--dry-run', '--json'], { env, encoding: 'utf8' });
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).skills.skills[0].canonical, '~/.agents/skills/foo');
  assert.equal(exists(canonical), true);
  const res = spawnSync(process.execPath, [BIN, 'remove', 'foo', '--yes', '--json'], { env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const json = JSON.parse(res.stdout);
  assert.equal(json.ok, true);
  assert.ok(json.backupId, 'a #259 snapshot was taken');
  assert.equal(exists(canonical), false);
  assert.equal(exists(path.join(home, '.claude', 'skills', 'foo')), false);
  const list = spawnSync(process.execPath, [BIN, 'backup', 'list', '--json'], { env, encoding: 'utf8' });
  assert.match(list.stdout, new RegExp(json.backupId));
  assert.ok(!res.stdout.includes(home), 'no home path in output');
});

// ── 6. TUI ───────────────────────────────────────────────────────────────────

test('TUI rows map to uninstall targets', () => {
  const catalog = [
    { id: 'util-tokenade', discoverKind: 'utility', checkCmd: 'tokenade' },
    { id: 'lsp-typescript', discoverKind: 'lsp', checkCmd: 'typescript-language-server' },
    CTX7,
  ];
  assert.equal(resolveTuiUninstallTarget({ itemKind: 'utility', id: 'tokenade' }, catalog).item.id, 'util-tokenade');
  assert.equal(resolveTuiUninstallTarget({ kind: 'lsp', lsp: { command: 'typescript-language-server' } }, catalog).item.id, 'lsp-typescript');
  assert.equal(resolveTuiUninstallTarget({ kind: 'mcp', name: 'context7-mcp', mcp: { name: 'context7-mcp' } }, catalog).item.id, 'mcp-context7');
  const adhoc = resolveTuiUninstallTarget({ kind: 'mcp', name: 'mine', mcp: { name: 'mine' } }, catalog).item;
  assert.deepEqual(adhoc.mcpNames, ['mine']);
  assert.deepEqual(resolveTuiUninstallTarget({ kind: 'skill', skill: { name: 'foo' } }, catalog).skillNames, ['foo']);
  assert.match(resolveTuiUninstallTarget({ itemKind: 'wsl-harness', name: 'Claude' }, catalog).error, /cannot be uninstalled/);
  assert.match(resolveTuiUninstallTarget({ itemKind: 'utility', id: 'unknown' }, catalog).error, /not a catalog utility/);
});

test('TUI X opens a destructive confirm (Cancel first) and runs the guarded service with the picked harnesses', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const state = { discoverCatalog: [CTX7], confirm: null };
  const calls = [];
  const notices = [];
  const services = {
    homeDir: home,
    uninstallPlanOpts: { resolveCommand: () => '/usr/local/lib/node_modules/@upstash/context7-mcp/bin/context7-mcp', classify: () => 'npm' },
    uninstallCatalogItem: async (item, onLine, opts) => (calls.push({ id: item.id, opts }), { ok: true }),
  };
  const core = {
    setNotice: (level, msg) => notices.push([level, msg]),
    render: () => {},
    runInModal: async (_title, fn) => fn(() => {}, null),
  };
  const { confirmUninstallItem } = createUninstallActions({ state, runtime: {}, services, core, actions: {} });
  await confirmUninstallItem({ kind: 'mcp', name: 'context7', mcp: { name: 'context7' } });
  assert.ok(state.confirm, notices.join(';'));
  assert.equal(state.confirm.destructive, true);
  assert.equal(state.confirm.selected, 1);
  assert.deepEqual(state.confirm.toggles.map((x) => x.id), ['claude', 'codex', 'cursor', 'package']);
  const toggles = state.confirm.toggles.map((x) => ({ ...x, checked: x.id === 'codex' }));
  await state.confirm.onConfirm({ toggles });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].opts.harnessIds, ['codex']);
  assert.equal(calls[0].opts.keepPackage, true);

  state.confirm = null;
  await confirmUninstallItem({ itemKind: 'cli', name: 'Claude' });
  assert.equal(state.confirm, null);
  assert.equal(notices.at(-1)[0], 'warn');
});

test('runUninstall (TUI service) streams lines and refuses without work', async (t) => {
  const home = tmpHome(t);
  seedSkillHome(home);
  const lines = [];
  const res = await runUninstall({ id: 'foo', name: 'foo', discoverKind: 'skill' }, (l) => lines.push(l), {
    homeDir: home,
    skillNames: ['foo'],
    snapshot: async () => 'snap-tui',
  });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap-tui');
  assert.ok(lines.some((l) => /foo: removed/.test(l)));
  const none = await runUninstall({ id: 'nothing', name: 'nothing', discoverKind: 'skill' }, () => {}, { homeDir: home, skillNames: ['nothing'] });
  assert.equal(none.ok, false);
  assert.match(none.error, /not installed/);
  const pub = publicUninstallPlan(await planUninstall({ id: 'bar', discoverKind: 'skill' }, { homeDir: home, skillNames: ['bar'] }));
  assert.equal(pub.skills.skills[0].canonical, '~/.agents/skills/bar');
});

// ── 7. Review follow-ups ──────────────────────────────────────────────────────

test('brew uninstall only removes the formula the catalog names, never a bigger keg', () => {
  const opts = { platform: 'darwin', activePath: '/opt/homebrew/bin/clangd', realpathSync: () => '/opt/homebrew/Cellar/llvm/19.1.0/bin/clangd' };
  assert.equal(buildUtilityUninstallAction({ checkCmd: 'clangd' }, 'brew', opts), null);
  const own = buildUtilityUninstallAction({ checkCmd: 'clangd', install: { cmd: 'brew', args: ['install', 'llvm'] } }, 'brew', opts);
  assert.deepEqual(own.args, ['uninstall', 'llvm']);
});

test('a harness config hm cannot update keeps the package in the preview too', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  put(path.join(home, '.gemini', 'settings.json'), '{ not json');
  const plan = await planUninstall(CTX7, { homeDir: home, resolveCommand: () => '/x/node_modules/y/context7-mcp', classify: () => 'npm' });
  assert.equal(plan.package.status, 'kept');
  assert.match(plan.package.reason, /gemini/);
});

test('lock entries: a failed skill keeps only its own entry; a lock-only skill reports removed', async (t) => {
  const home = tmpHome(t);
  const canonical = seedSkillHome(home);
  const lockPath = path.join(home, '.agents', '.skill-lock.json');
  const lock = JSON.parse(read(lockPath));
  lock.skills.ghost = { source: 'owner/pack' };
  put(lockPath, JSON.stringify(lock));
  const plan = planSkillUninstall(['foo', 'ghost'], { homeDir: home });
  const res = await applySkillUninstallPlan(plan, {
    snapshot: async () => (fs.writeFileSync(path.join(canonical, 'late.md'), 'x'), 'snap'),
  });
  assert.equal(res.status.get('foo'), 'error');
  assert.equal(res.status.get('ghost'), 'removed');
  assert.deepEqual(Object.keys(JSON.parse(read(lockPath)).skills).sort(), ['bar', 'foo']);
});

test('skill directories: typed case is kept, and an installed skill beats a catalog alias', async (t) => {
  const home = tmpHome(t);
  put(path.join(home, '.agents', 'skills', 'My-Skill', 'SKILL.md'), 'x');
  put(path.join(home, '.agents', 'skills', 'fetch', 'SKILL.md'), 'x');
  const { resolveUninstallTarget } = await import('../../src/cli/uninstall.js');
  const mixed = await resolveUninstallTarget('My-Skill', { homeDir: home });
  assert.deepEqual(mixed.skillNames, ['My-Skill']);
  const fetch = await resolveUninstallTarget('fetch', { homeDir: home });
  assert.deepEqual(fetch.skillNames, ['fetch'], 'not the mcp-fetch alias');
  const exact = await resolveUninstallTarget('mcp-fetch', { homeDir: home });
  assert.equal(exact.item.id, 'mcp-fetch');
});

test('TUI: skill rows use the directory id; the package needs every harness checked', async (t) => {
  const row = { kind: 'skill', name: 'PDF Tools', skill: { id: 'pdf-tools', name: 'PDF Tools' } };
  assert.deepEqual(resolveTuiUninstallTarget(row, []).skillNames, ['pdf-tools']);
  const home = tmpHome(t);
  seedMcpHome(home);
  const state = { discoverCatalog: [CTX7], confirm: null };
  const calls = [];
  const notices = [];
  const services = {
    homeDir: home,
    uninstallPlanOpts: { resolveCommand: () => '/x/node_modules/y/context7-mcp', classify: () => 'npm' },
    uninstallCatalogItem: async (item, onLine, opts) => (calls.push(opts), { ok: true }),
  };
  const core = { setNotice: (l, m) => notices.push(m), render: () => {}, runInModal: async (_t, fn) => fn(() => {}, null) };
  const { confirmUninstallItem } = createUninstallActions({ state, runtime: {}, services, core, actions: {} });
  await confirmUninstallItem({ kind: 'mcp', name: 'context7', mcp: { name: 'context7' } });
  const subsetWithPackage = state.confirm.toggles.map((x) => ({ ...x, checked: x.id === 'codex' || x.id === 'package' }));
  await state.confirm.onConfirm({ toggles: subsetWithPackage });
  assert.equal(calls.length, 0);
  assert.match(notices.at(-1), /every harness/);
  await state.confirm.onConfirm({ toggles: state.confirm.toggles });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].harnessIds, undefined);
  assert.equal(calls[0].keepPackage, false);
});

test('a config another program rewrites mid-uninstall is backed up again before hm writes it', async (t) => {
  const home = tmpHome(t);
  seedMcpHome(home);
  const plan = planMcpUninstall(CTX7, { homeDir: home, harnessIds: ['claude'] });
  const calls = [];
  const claudePath = path.join(home, '.claude.json');
  const res = await applyMcpUninstallPlan(plan, {
    homeDir: home,
    snapshot: async (paths) => {
      calls.push(paths);
      if (calls.length === 1) fs.writeFileSync(claudePath, JSON.stringify({ added: 1, mcpServers: { context7: { command: 'context7-mcp' } } }));
      return `snap-${calls.length}`;
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2, 'the re-planned file is captured before the write');
  assert.deepEqual(JSON.parse(read(claudePath)), { added: 1, mcpServers: {} });
  assert.equal(resolveTuiUninstallTarget({ itemKind: 'utility', id: 'RG' }, [{ id: 'util-ripgrep', discoverKind: 'utility', checkCmd: 'rg' }]).item.id, 'util-ripgrep');
});
