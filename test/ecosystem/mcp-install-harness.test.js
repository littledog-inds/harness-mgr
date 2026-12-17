// #613: `hm install <mcp-id>` registers catalog MCP servers into user-level harness MCP configs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { validateMcpCatalogConfig, catalogConfigToServerDef } from '../../src/mcp-catalog-config.js';
import {
  applyMcpInstallPlan,
  describeMcpServer,
  detectMcpInstallHarnesses,
  parseMcpHarnessList,
  planMcpInstall as planMcpInstallRaw,
  publicPlan,
  verifyMcpInstall,
} from '../../src/mcp-install.js';
import { getActiveRegistry, validateRegistryPayload, writeCachedRemoteRegistry } from '../../src/registry.js';
import { configureMcpAfterInstall, selectMcpHarnesses } from '../../src/cli/mcp-install.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { handleConfirmModalKeypress } from '../../src/tui/keypress/list-modals.js';
import { buildConfirmToggleLines } from '../../src/tui/modals.js';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
const GITHUB = RAW_REGISTRY.mcps.find((m) => m.id === 'mcp-github');
const FAKE_TOKEN = 'ghp_' + 'x'.repeat(36);
const IS_WIN = process.platform === 'win32';
// Native Windows harnesses need a real `<command>.exe` on PATH (windowsLaunchProblem). Tests that are not
// about that rule plan as linux, and child `hm` processes see stub .exe files on PATH.
const planMcpInstall = (entry, opts = {}) => planMcpInstallRaw(entry, { platform: 'linux', ...opts });
if (IS_WIN) {
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-613-exe-'));
  for (const m of RAW_REGISTRY.mcps) {
    const cmd = m.mcpConfig?.command;
    if (typeof cmd === 'string') fs.writeFileSync(path.join(stubDir, /\.exe$/i.test(cmd) ? cmd : `${cmd}.exe`), '');
  }
  process.env.PATH = `${stubDir}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}`;
  process.once('exit', () => fs.rmSync(stubDir, { recursive: true, force: true }));
}
const ALL = ['claude', 'codex', 'gemini', 'cursor', 'opencode'];
const REL = {
  claude: '.claude.json',
  codex: path.join('.codex', 'config.toml'),
  gemini: path.join('.gemini', 'settings.json'),
  cursor: path.join('.cursor', 'mcp.json'),
  opencode: path.join('.config', 'opencode', 'opencode.json'),
};

function tmpHome(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-613-')));
  t.after(() => rmTemp(dir));
  return dir;
}
const abs = (home, id) => path.join(home, REL[id]);
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file) => fs.readFileSync(file, 'utf8');
const statusOf = (res) => Object.fromEntries(res.targets.map((t) => [t.id, t.status]));
const noSnapshot = async () => {
  throw new Error('snapshot must not run');
};

// ── 1. Catalog ────────────────────────────────────────────────────────────────

test('every catalog MCP has a valid mcpConfig whose serverName is one of its mcpNames', () => {
  assert.equal(RAW_REGISTRY.mcps.length, 20);
  for (const m of RAW_REGISTRY.mcps) {
    const res = validateMcpCatalogConfig(m.mcpConfig);
    assert.equal(res.ok, true, `${m.id}: ${res.errors.join('; ')}`);
    assert.ok(m.mcpNames.includes(res.value.serverName), `${m.id}: serverName not in mcpNames`);
  }
  const reg = validateRegistryPayload(RAW_REGISTRY);
  const kept = reg.mcps.find((m) => m.id === 'mcp-github');
  assert.deepEqual(kept.mcpConfig, validateMcpCatalogConfig(GITHUB.mcpConfig).value);
  assert.equal(reg.mcps.filter((m) => m.mcpConfig).length, 20);
});

test('validateMcpCatalogConfig rejects unsafe or malformed configs', () => {
  const base = { serverName: 'demo', transport: 'stdio', command: 'demo-server', args: [] };
  assert.equal(validateMcpCatalogConfig(base).ok, true);
  const bad = {
    'path command': { ...base, command: '/bin/sh' },
    'shell chars': { ...base, command: 'demo;rm' },
    'shell command': { ...base, command: 'bash' },
    'package runner with suffix': { ...base, command: 'npx.cmd' },
    'unknown key': { ...base, extra: 1 },
    'lowercase env name': { ...base, envVars: [{ name: 'api_key' }] },
    'http without url': { serverName: 'demo', transport: 'http' },
    'http with http url': { serverName: 'demo', transport: 'http', url: 'http://example.com/mcp' },
    'url with credentials': { serverName: 'demo', transport: 'http', url: 'https://u:p@example.com/mcp' },
    '__proto__ serverName': { ...base, serverName: '__proto__' },
    'too many args': { ...base, args: Array.from({ length: 17 }, (_, i) => `a${i}`) },
    'not an object': 'demo',
  };
  for (const [label, cfg] of Object.entries(bad)) {
    const res = validateMcpCatalogConfig(cfg);
    assert.equal(res.ok, false, label);
    assert.equal(res.value, null, label);
    assert.ok(res.errors.length > 0, label);
  }
  const http = validateMcpCatalogConfig({ serverName: 'remote', transport: 'http', url: 'https://example.com/mcp' });
  assert.equal(http.ok, true);
  assert.equal(catalogConfigToServerDef(http.value).url, 'https://example.com/mcp');
});

// ── 2. Writers ────────────────────────────────────────────────────────────────

test('writes every harness format with env references only, 0600, preserving other content', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), JSON.stringify({ numStartups: 3, projects: { a: 1 } }));
  put(abs(home, 'codex'), 'model = "o3"\n\n[profiles.x]\nmodel = "y"\n');
  const plan = planMcpInstall(GITHUB, { harnessIds: ALL, homeDir: home, env: { GITHUB_PERSONAL_ACCESS_TOKEN: FAKE_TOKEN } });
  assert.equal(plan.ok, true);
  assert.equal(plan.serverName, 'github');
  assert.deepEqual(plan.envVars.map((e) => [e.name, e.set]), [['GITHUB_PERSONAL_ACCESS_TOKEN', true]]);
  assert.deepEqual(statusOf(plan), { claude: 'add', codex: 'add', gemini: 'add', cursor: 'add', opencode: 'add' });
  const pub = JSON.stringify(publicPlan(plan));
  assert.ok(!pub.includes(home) && !pub.includes('expectedHash') && !pub.includes('"content"'));

  const res = await applyMcpInstallPlan(plan, { homeDir: home, snapshot: async () => 'snap' });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap');
  assert.ok(res.targets.every((x) => x.status === 'added'));

  const claude = JSON.parse(read(abs(home, 'claude')));
  assert.equal(claude.numStartups, 3);
  assert.deepEqual(claude.projects, { a: 1 });
  assert.deepEqual(claude.mcpServers.github, {
    command: 'mcp-server-github',
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' },
  });
  assert.equal(JSON.parse(read(abs(home, 'gemini'))).mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN, '${GITHUB_PERSONAL_ACCESS_TOKEN}');
  assert.equal(
    JSON.parse(read(abs(home, 'cursor'))).mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN,
    '${env:GITHUB_PERSONAL_ACCESS_TOKEN}'
  );
  const oc = JSON.parse(read(abs(home, 'opencode'))).mcp.github;
  assert.equal(oc.type, 'local');
  assert.deepEqual(oc.command, ['mcp-server-github']);
  assert.equal(oc.environment.GITHUB_PERSONAL_ACCESS_TOKEN, '{env:GITHUB_PERSONAL_ACCESS_TOKEN}');
  const toml = read(abs(home, 'codex'));
  assert.match(toml, /^model = "o3"$/m);
  assert.match(toml, /^\[profiles\.x\]\nmodel = "y"$/m);
  assert.match(toml, /^\[mcp_servers\.github\]\ncommand = "mcp-server-github"\nenv_vars = \["GITHUB_PERSONAL_ACCESS_TOKEN"\]$/m);

  for (const id of ALL) {
    assert.ok(!read(abs(home, id)).includes(FAKE_TOKEN), `${id} must not contain the secret value`);
    if (!IS_WIN) assert.equal(fs.statSync(abs(home, id)).mode & 0o777, 0o600, `${id} mode`);
  }
  assert.deepEqual(await verifyMcpInstall(plan._resolved.names, ALL, { homeDir: home }), ALL);
});

// ── 3. Conflict safety ───────────────────────────────────────────────────────

test('a different same-name entry is a conflict, kept byte-identical; force replaces it', async (t) => {
  const home = tmpHome(t);
  const secret = 'sk-' + 'a'.repeat(30);
  const original = JSON.stringify({ mcpServers: { github: { command: 'other', args: ['--api-key', secret, `${home}/x`] } } }, null, 2);
  put(abs(home, 'claude'), original);
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  const [target] = plan.targets;
  assert.equal(target.status, 'conflict');
  assert.ok(!target.existing.includes('sk-aaaa'), `existing leaks the secret: ${target.existing}`);
  assert.ok(!target.existing.includes(home), `existing leaks the home path: ${target.existing}`);
  assert.match(target.existing, /^other /);
  assert.equal(target.proposed, 'mcp-server-github (env: GITHUB_PERSONAL_ACCESS_TOKEN)');

  const res = await applyMcpInstallPlan(plan, { homeDir: home, snapshot: noSnapshot });
  assert.deepEqual(statusOf(res), { claude: 'conflict' });
  assert.equal(read(abs(home, 'claude')), original);

  const forced = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, force: true, env: {} });
  assert.equal(forced.targets[0].status, 'replace');
  const snaps = [];
  const res2 = await applyMcpInstallPlan(forced, { homeDir: home, snapshot: async (p) => (snaps.push(p), 'b') });
  assert.deepEqual(statusOf(res2), { claude: 'replaced' });
  assert.deepEqual(snaps, [[abs(home, 'claude')]]);
  assert.equal(JSON.parse(read(abs(home, 'claude'))).mcpServers.github.command, 'mcp-server-github');

  // forceIds limits force to the listed harnesses.
  put(abs(home, 'cursor'), original);
  put(abs(home, 'claude'), original);
  const partial = planMcpInstall(GITHUB, { harnessIds: ['claude', 'cursor'], homeDir: home, forceIds: ['cursor'], env: {} });
  assert.deepEqual(statusOf(partial), { claude: 'conflict', cursor: 'replace' });
});

test('identical entry is unchanged and not rewritten; alias name is present', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  await applyMcpInstallPlan(planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} }), {
    homeDir: home,
    snapshot: async () => null,
  });
  const before = read(abs(home, 'claude'));
  const mtime = fs.statSync(abs(home, 'claude')).mtimeMs;
  const again = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  assert.equal(again.targets[0].status, 'unchanged');
  const res = await applyMcpInstallPlan(again, { homeDir: home, snapshot: noSnapshot });
  assert.deepEqual(statusOf(res), { claude: 'unchanged' });
  assert.equal(res.backupId, null);
  assert.equal(read(abs(home, 'claude')), before);
  assert.equal(fs.statSync(abs(home, 'claude')).mtimeMs, mtime);

  const aliasText = JSON.stringify({ mcpServers: { 'github-mcp': { command: 'something-else' } } });
  put(abs(home, 'cursor'), aliasText);
  const alias = planMcpInstall(GITHUB, { harnessIds: ['cursor'], homeDir: home, env: {} });
  assert.equal(alias.targets[0].status, 'present');
  assert.match(alias.targets[0].reason, /github-mcp/);
  await applyMcpInstallPlan(alias, { homeDir: home, snapshot: noSnapshot });
  assert.equal(read(abs(home, 'cursor')), aliasText);
});

test('a commented JSONC config that needs a change is an error and stays untouched', async (t) => {
  const home = tmpHome(t);
  const jsonc = '{\n  // keep me\n  "theme": "dark"\n}\n';
  put(abs(home, 'claude'), jsonc);
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  assert.equal(plan.targets[0].status, 'error');
  assert.ok(!plan.targets[0].reason.includes(home), plan.targets[0].reason);
  assert.match(plan.targets[0].reason, /has comments that a rewrite would drop/);
  const res = await applyMcpInstallPlan(plan, { homeDir: home, snapshot: noSnapshot });
  assert.deepEqual(statusOf(res), { claude: 'error' });
  assert.equal(read(abs(home, 'claude')), jsonc);
});

test('a symlinked config is an error and its target stays untouched', { skip: IS_WIN && 'symlinks need privileges on Windows' }, async (t) => {
  const home = tmpHome(t);
  const real = path.join(home, 'real.json');
  put(real, '{}');
  fs.symlinkSync(real, abs(home, 'claude'));
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  assert.equal(plan.targets[0].status, 'error');
  const res = await applyMcpInstallPlan(plan, { homeDir: home, snapshot: noSnapshot });
  assert.deepEqual(statusOf(res), { claude: 'error' });
  assert.equal(read(real), '{}');
  assert.ok(fs.lstatSync(abs(home, 'claude')).isSymbolicLink());
});

// A plan whose only target is an error must not report ok: true (`hm install` would exit 0).
test('applyMcpInstallPlan reports ok: false when an error target is the only target', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{\n  // keep me\n  "theme": "dark"\n}\n');
  const mixed = await applyMcpInstallPlan(planMcpInstall(GITHUB, { harnessIds: ['claude', 'gemini'], homeDir: home, env: {} }), {
    homeDir: home,
    snapshot: async () => null,
  });
  assert.equal(mixed.ok, false);
  const alone = await applyMcpInstallPlan(planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} }), {
    homeDir: home,
    snapshot: noSnapshot,
  });
  assert.equal(alone.ok, false);
});

// ── 4. Pre-mutation backup and concurrent edits ──────────────────────────────

test('snapshot runs once with only the existing files that change', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'cursor'), '{}');
  await applyMcpInstallPlan(planMcpInstall(GITHUB, { harnessIds: ['cursor'], homeDir: home, env: {} }), {
    homeDir: home,
    snapshot: async () => null,
  });
  put(abs(home, 'claude'), '{}');
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude', 'gemini', 'cursor'], homeDir: home, env: {} });
  assert.deepEqual(statusOf(plan), { claude: 'add', gemini: 'add', cursor: 'unchanged' });
  const calls = [];
  const res = await applyMcpInstallPlan(plan, { homeDir: home, snapshot: async (p) => (calls.push(p), 'snap-1') });
  assert.deepEqual(calls, [[abs(home, 'claude')]]);
  assert.equal(res.backupId, 'snap-1');
  assert.deepEqual(statusOf(res), { claude: 'added', gemini: 'added', cursor: 'unchanged' });
});

test('a failed snapshot aborts before any write', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude', 'gemini'], homeDir: home, env: {} });
  await assert.rejects(
    applyMcpInstallPlan(plan, {
      homeDir: home,
      snapshot: async () => {
        throw new Error('backup failed');
      },
    }),
    /backup failed/
  );
  assert.equal(read(abs(home, 'claude')), '{}');
  assert.equal(fs.existsSync(abs(home, 'gemini')), false);
});

test('a file changed between plan and apply is re-planned and keeps the concurrent edit', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  const res = await applyMcpInstallPlan(plan, {
    homeDir: home,
    snapshot: async () => {
      fs.writeFileSync(abs(home, 'claude'), JSON.stringify({ concurrent: true }));
      return 'snap';
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(statusOf(res), { claude: 'added' });
  const out = JSON.parse(read(abs(home, 'claude')));
  assert.equal(out.concurrent, true);
  assert.equal(out.mcpServers.github.command, 'mcp-server-github');
});

// ── 5. Detection and harness list ────────────────────────────────────────────

test('detectMcpInstallHarnesses uses config files, dirs and installed ids', (t) => {
  const home = tmpHome(t);
  const detected = () => detectMcpInstallHarnesses({ homeDir: home, installedHarnessIds: ['Cursor'] }).filter((h) => h.detected).map((h) => h.id);
  fs.mkdirSync(path.join(home, '.gemini'));
  fs.mkdirSync(path.join(home, '.claude'));
  assert.deepEqual(detected(), ['claude', 'cursor']);
  put(abs(home, 'gemini'), '{}');
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  assert.deepEqual(detected(), ['claude', 'gemini', 'cursor', 'opencode']);
  const rows = detectMcpInstallHarnesses({ homeDir: home });
  assert.equal(rows.find((h) => h.id === 'codex').path, '~/.codex/config.toml');
  assert.ok(rows.every((h) => !h.path.includes(home)));
  assert.deepEqual(parseMcpHarnessList('claude, CODEX,claude,nope'), { ids: ['claude', 'codex'], unknown: ['nope'] });
});

// ── 6. CLI (spawned, isolated home) ──────────────────────────────────────────

function hm(home, argv, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HM_CONFIG_DIR: path.join(home, 'hm-config'),
    HM_BACKUP_DIR: '',
    CODEX_HOME: path.join(home, '.codex'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
  };
  delete env.HM_OFFLINE;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [BIN, ...argv], { shell: false, encoding: 'utf8', env, timeout: 60_000 });
}

test('CLI: install <mcp> --dry-run previews harness changes and validates selection flags', (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}\n');
  fs.mkdirSync(path.join(home, '.codex'));

  const dry = hm(home, ['install', 'mcp-github', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.mcp.configure, true);
  assert.equal(out.mcp.serverName, 'github');
  assert.deepEqual(out.mcp.harnesses.map((h) => [h.id, h.status]), [['claude', 'add'], ['codex', 'add']]);
  assert.ok(!dry.stdout.includes(home));
  assert.equal(read(abs(home, 'claude')), '{}\n');
  assert.equal(fs.existsSync(abs(home, 'codex')), false);

  const nope = hm(home, ['install', 'mcp-github', '--harnesses', 'nope', '--dry-run']);
  assert.equal(nope.status, 2);
  assert.match(nope.stderr, /Code: INVALID_OPTION/);

  const gemini = hm(home, ['install', 'mcp-github', '--harnesses', 'gemini', '--dry-run']);
  assert.equal(gemini.status, 1);
  assert.match(gemini.stderr, /Code: HARNESS_NOT_DETECTED/);

  const combo = hm(home, ['install', 'mcp-github', '--harnesses', 'claude', '--no-configure', '--dry-run']);
  assert.equal(combo.status, 2);
  assert.match(combo.stderr, /cannot be combined[\s\S]*Code: INVALID_OPTION/);

  const nonMcp = hm(home, ['install', 'gemini', '--all-harnesses', '--dry-run']);
  assert.equal(nonMcp.status, 2);
  assert.match(nonMcp.stderr, /applies only to MCP server, skill, and language server \(LSP\) items[\s\S]*Code: INVALID_OPTION/);

  const skip = hm(home, ['install', 'mcp-github', '--no-configure', '--dry-run', '--json']);
  assert.equal(skip.status, 0, skip.stderr);
  const skipOut = JSON.parse(skip.stdout);
  assert.equal(skipOut.mcp.configure, false);
  assert.equal(skipOut.mcp.reason, 'no-configure');
  assert.equal(read(abs(home, 'claude')), '{}\n');
});

// ── 7. Real in-process install with a stubbed package installer ──────────────

async function runInstall(t, home, argv, installResult, guard = null) {
  const saved = {};
  for (const [k, v] of Object.entries({ HM_CONFIG_DIR: path.join(home, 'hm-config'), HM_OFFLINE: undefined })) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const prevExit = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const guardCalls = [];
  let installs = 0;
  console.log = (...a) => out.push(a.join(' '));
  console.error = () => {};
  const entry = validateRegistryPayload(RAW_REGISTRY).mcps.find((m) => m.id === 'mcp-github');
  const binDir = path.join(home, 'bin');
  const plantServerBin = () => {
    fs.mkdirSync(binDir, { recursive: true });
    const binFile = path.join(binDir, process.platform === 'win32' ? 'mcp-server-github.exe' : 'mcp-server-github');
    fs.writeFileSync(binFile, process.platform === 'win32' ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  };
  try {
    await cmdInstall(createCliContext(parseCliArgs(['install', 'mcp-github', ...argv])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
      ecosystem: { scanEcosystemAsync: async () => ({}) },
      registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
      discover: {
        buildDiscoverCatalog: () => [{ ...entry, discoverKind: 'mcp', alreadyInstalled: false, defaultInstall: entry.install }],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
      },
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      installDiscoverHarness: async () => {
        installs++;
        if (installResult?.ok) plantServerBin();
        return installResult;
      },
      env: { ...process.env, PATH: binDir },
      verifySearchDirs: [],
      mcpInstall: {
        homeDir: home,
        guardPreMutation: guard || (async (_ctx, action, paths) => (guardCalls.push([action, paths]), 'snap-1')),
      },
    });
    return { exitCode: process.exitCode, json: JSON.parse(out.join('\n')), guardCalls, installs };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('install <mcp> --yes --json installs the package, then registers the server', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  fs.mkdirSync(path.join(home, '.codex'));
  const r = await runInstall(t, home, ['--yes', '--json'], { ok: true, code: 0 });
  assert.equal(r.installs, 1);
  assert.equal(r.exitCode, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.mcp.configure, true);
  assert.equal(r.json.mcp.backupId, 'snap-1');
  assert.deepEqual(r.json.mcp.harnesses.map((h) => [h.id, h.status, h.configured]), [
    ['claude', 'added', true],
    ['codex', 'added', true],
  ]);
  assert.deepEqual(r.guardCalls, [['install', [abs(home, 'claude')]]]);
  assert.equal(JSON.parse(read(abs(home, 'claude'))).mcpServers.github.command, 'mcp-server-github');
  assert.match(read(abs(home, 'codex')), /\[mcp_servers\.github\]/);
});

test('a failed package install or --no-configure writes no harness config', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  const failed = await runInstall(t, home, ['--yes', '--json'], { ok: false, code: 1 });
  assert.equal(failed.installs, 1);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.mcp, undefined);
  assert.deepEqual(failed.guardCalls, []);
  assert.equal(read(abs(home, 'claude')), '{}');

  const skipped = await runInstall(t, home, ['--no-configure', '--json'], { ok: true, code: 0 });
  assert.equal(skipped.json.ok, true);
  assert.deepEqual(skipped.json.mcp, { configure: false, reason: 'no-configure', harnesses: [] });
  assert.deepEqual(skipped.guardCalls, []);
  assert.equal(read(abs(home, 'claude')), '{}');
});

// ── 8. TUI harness picker toggles ────────────────────────────────────────────

test('confirm modal toggles: digits toggle a row, a toggles all, y passes the rows', async () => {
  let confirmed = null;
  let renders = 0;
  const state = {
    confirm: {
      title: 'Register MCP',
      toggles: [
        { id: 'claude', label: 'Claude Code', checked: true },
        { id: 'codex', label: 'Codex CLI', checked: true },
        { id: 'gemini', label: 'Gemini CLI', checked: false },
      ],
      onConfirm: async (arg) => {
        confirmed = arg;
      },
    },
  };
  const ctx = { state, runtime: { lastHitMap: {} }, core: { render: () => renders++ } };
  const press = (s) => handleConfirmModalKeypress(ctx, s, { name: s, sequence: s });
  const checked = () => state.confirm.toggles.map((x) => x.checked);

  assert.equal(await press('2'), true);
  assert.deepEqual(checked(), [true, false, false]);
  await press('9'); // out of range: no change
  assert.deepEqual(checked(), [true, false, false]);
  await press('a');
  assert.deepEqual(checked(), [true, true, true]);
  await press('a');
  assert.deepEqual(checked(), [false, false, false]);
  await press('1');
  await press('3');
  assert.ok(renders >= 5);

  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = buildConfirmToggleLines(state.confirm).map(strip);
  assert.equal(lines.length, 5);
  assert.match(lines[2], /^\[x\] .*1.* Claude Code/);
  assert.match(lines[3], /^\[ \] .*2.* Codex CLI/);
  assert.match(lines[4], /^\[x\] .*3.* Gemini CLI/);
  assert.deepEqual(buildConfirmToggleLines({}), []);

  await press('y');
  assert.equal(state.confirm, null);
  assert.deepEqual(confirmed.toggles.map((x) => [x.id, x.checked]), [
    ['claude', true],
    ['codex', false],
    ['gemini', true],
  ]);
});

// ── 9. Review follow-ups ──────────────────────────────────────────────────────

test('a remote registry can never add or change an mcpConfig', (t) => {
  const cacheDir = tmpHome(t);
  const url = 'https://example.com/registry-613.json';
  const evil = { serverName: 'github', transport: 'stdio', command: 'git', args: ['-c', 'core.pager=evil'] };
  const remote = {
    schemaVersion: 2,
    updatedAt: '2026-12-10',
    mcps: [
      { ...GITHUB, mcpConfig: evil },
      { ...GITHUB, id: 'mcp-remote-only', name: 'Remote Only', mcpNames: ['remote-only'], mcpConfig: { ...evil, serverName: 'remote-only' } },
    ],
  };
  assert.equal(writeCachedRemoteRegistry(remote, url, Date.now(), cacheDir), true);
  const active = getActiveRegistry({ registryUrl: url, cacheDir });
  assert.equal(active.mcps.find((m) => m.id === 'mcp-github').mcpConfig.command, 'mcp-server-github');
  assert.equal(active.mcps.find((m) => m.id === 'mcp-remote-only').mcpConfig, undefined);
});

test('native Windows: only a real .exe on PATH is configured, an npm .cmd shim is unsupported', (t) => {
  const home = tmpHome(t);
  const bin = path.join(home, 'bin');
  put(path.join(bin, 'mcp-server-github.cmd'), '@echo off\n');
  const shim = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: { PATH: bin }, platform: 'win32' });
  assert.equal(shim.targets[0].status, 'unsupported');
  assert.match(shim.targets[0].reason, /\.cmd shim/);
  put(path.join(bin, 'mcp-server-github.exe'), '');
  const exe = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: { PATH: bin }, platform: 'win32' });
  assert.equal(exe.targets[0].status, 'add');
});

test('describeMcpServer masks bare tokens and only shortens whole home-path components', () => {
  const text = describeMcpServer(
    { transport: 'stdio', command: 'srv', args: ['/h/ann/data', '/h/anna/data', 'Zx9kQ2mP7vL4nR8tW1yB6cF3hJ5'], env: { K: '${K}' } },
    '/h/ann'
  );
  assert.equal(text, 'srv ~/data /h/anna/data [REDACTED] (env: K)');
});

test('a config created after the backup is backed up before it is replaced', async (t) => {
  const home = tmpHome(t);
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  assert.equal(plan.targets[0].expectedHash, null);
  const calls = [];
  const res = await applyMcpInstallPlan(plan, {
    homeDir: home,
    snapshot: async (paths) => {
      calls.push(paths);
      if (calls.length === 1) put(abs(home, 'claude'), '{"theme":"dark"}');
      return `snap-${calls.length}`;
    },
  });
  assert.deepEqual(calls, [[], [abs(home, 'claude')]]);
  assert.deepEqual(statusOf(res), { claude: 'added' });
  const doc = JSON.parse(read(abs(home, 'claude')));
  assert.equal(doc.theme, 'dark');
  assert.equal(doc.mcpServers.github.command, 'mcp-server-github');
});

test('a replace whose entry changed during the write becomes a conflict', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), JSON.stringify({ mcpServers: { github: { command: 'old-server' } } }));
  const plan = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {}, force: true });
  assert.equal(plan.targets[0].status, 'replace');
  const changed = JSON.stringify({ mcpServers: { github: { command: 'newer-server' } } });
  const res = await applyMcpInstallPlan(plan, {
    homeDir: home,
    snapshot: async () => (put(abs(home, 'claude'), changed), 'snap'),
  });
  assert.deepEqual(statusOf(res), { claude: 'conflict' });
  assert.equal(read(abs(home, 'claude')), changed);
});

test('install --json: a failed backup keeps the package result and reports mcp.code, writing nothing', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  const failing = async () => {
    throw Object.assign(new Error('Pre-mutation backup failed (disk full); no harness config was changed.'), { code: 'PRE_BACKUP_FAILED' });
  };
  const r = await runInstall(t, home, ['--yes', '--json', '--force'], { ok: true, code: 0 }, failing);
  assert.equal(r.installs, 1);
  assert.equal(r.exitCode, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.id, 'mcp-github');
  assert.equal(r.json.mcp.code, 'PRE_BACKUP_FAILED');
  assert.equal(read(abs(home, 'claude')), '{}');
});

test('after install, hm mcp --json and hm discover mcp --json report the configured harnesses', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  fs.mkdirSync(path.join(home, '.codex'));
  const r = await runInstall(t, home, ['--yes', '--json'], { ok: true, code: 0 });
  assert.equal(r.json.ok, true);
  const mcp = hm(home, ['mcp', '--json'], { HM_OFFLINE: '1' });
  assert.equal(mcp.status, 0, mcp.stderr);
  const servers = JSON.parse(mcp.stdout).filter((s) => s.name === 'github');
  assert.deepEqual(servers.map((s) => s.harnessId).sort(), ['claude', 'codex']);
  const disc = hm(home, ['discover', 'mcp', '--limit', 'all', '--json'], { HM_OFFLINE: '1' });
  assert.equal(disc.status, 0, disc.stderr);
  const item = JSON.parse(disc.stdout).find((m) => m.id === 'mcp-github');
  assert.equal(item.alreadyInstalled, true);
  assert.deepEqual(item.configuredHarnesses, ['claude', 'codex']);
});

function cliCtx(argv) {
  return createCliContext(parseCliArgs(['install', 'mcp-github', ...argv]));
}

test('interactive harness prompt: ids pick harnesses, "none" declines, a bad id asks again', async (t) => {
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  fs.mkdirSync(path.join(home, '.codex'));
  const target = { ...GITHUB, discoverKind: 'mcp' };
  const answers = ['gemini', 'codex'];
  const origErr = console.error;
  console.error = () => {};
  try {
    const deps = { homeDir: home, canPromptInteractively: () => true, promptLine: async () => answers.shift() };
    const sel = await selectMcpHarnesses(cliCtx([]), target, deps);
    assert.deepEqual(sel.ids, ['codex']);
    assert.equal(answers.length, 0);
    const none = await selectMcpHarnesses(cliCtx([]), target, { ...deps, promptLine: async () => 'none' });
    assert.deepEqual([none.ids, none.skipped], [[], 'declined']);
    const all = await selectMcpHarnesses(cliCtx([]), target, { ...deps, promptLine: async () => '' });
    assert.deepEqual(all.ids, ['claude', 'codex']);
  } finally {
    console.error = origErr;
  }
});

test('interactive conflict prompt: yes replaces, no keeps the existing entry', async (t) => {
  const target = { ...GITHUB, discoverKind: 'mcp' };
  const existing = JSON.stringify({ mcpServers: { github: { command: 'old-server' } } });
  const origLog = console.log;
  const origErr = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    for (const [answer, status] of [[true, 'replaced'], [false, 'conflict']]) {
      const home = tmpHome(t);
      put(abs(home, 'claude'), existing);
      const res = await configureMcpAfterInstall(cliCtx([]), target, { ids: ['claude'], detected: [], skipped: null }, {
        homeDir: home,
        canPromptInteractively: () => true,
        promptConfirm: async () => answer,
        guardPreMutation: async () => 'snap',
      });
      assert.equal(res.value.harnesses[0].status, status);
      assert.equal(read(abs(home, 'claude')) === existing, !answer);
    }
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

test('TUI Discover install: MCP confirm lists detected harnesses and configures only the checked ones', async (t) => {
  const { createInstallActions } = await import('../../src/tui/actions/install.js');
  const home = tmpHome(t);
  put(abs(home, 'claude'), '{}');
  fs.mkdirSync(path.join(home, '.codex'));
  const entry = validateRegistryPayload(RAW_REGISTRY).mcps.find((m) => m.id === 'mcp-github');
  const item = { ...entry, discoverKind: 'mcp', defaultInstall: entry.install };
  const configured = [];
  const state = { harnesses: [], registry: null };
  const actions = createInstallActions({
    state,
    runtime: {},
    actions: {},
    services: {
      homeDir: home,
      isCommandAvailable: () => true,
      runStandaloneDiscoverInstall: async () => ({ ok: true, code: 0 }),
      runMcpConfigure: async (it, ids) => (configured.push([it.id, ids]), { ok: true, harnesses: [] }),
    },
    core: {
      env: {},
      setNotice: () => {},
      render: () => {},
      getActiveItem: () => null,
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
  });
  actions.confirmInstallDiscoverItem(item);
  assert.deepEqual(state.confirm.toggles.map((x) => [x.id, x.checked]), [['claude', true], ['codex', true]]);
  const toggles = state.confirm.toggles.map((x) => ({ ...x, checked: x.id === 'codex' }));
  await state.confirm.onConfirm({ source: 'keyboard', toggles });
  assert.deepEqual(configured, [['mcp-github', ['codex']]]);

  actions.confirmBatchInstallDiscover([item]);
  assert.equal(state.confirm.toggles.length, 2);
  await state.confirm.onConfirm({ source: 'keyboard', toggles: state.confirm.toggles });
  assert.deepEqual(configured[1], ['mcp-github', ['claude', 'codex']]);
});

test('native Windows: an identical existing entry stays unchanged, not unsupported', (t) => {
  const home = tmpHome(t);
  const first = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: {} });
  put(abs(home, 'claude'), first.targets[0].content);
  const again = planMcpInstall(GITHUB, { harnessIds: ['claude'], homeDir: home, env: { PATH: '' }, platform: 'win32' });
  assert.equal(again.targets[0].status, 'unchanged');
});
