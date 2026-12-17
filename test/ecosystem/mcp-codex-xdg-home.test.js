// #622: Honour CODEX_HOME and XDG_CONFIG_HOME for harness MCP config paths + fix redactSecretsText double-bracket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { resolveHarnessMcpPaths, resolveMcpInstallTargetPath } from '../../src/ecosystem/mcp-paths.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { scanEcosystem } from '../../src/ecosystem.js';
import {
  applyMcpInstallPlan,
  applyMcpUninstallPlan,
  describeMcpServer,
  detectMcpInstallHarnesses,
  MCP_INSTALL_TARGETS,
  planMcpInstall as planMcpInstallRaw,
  planMcpUninstall,
  verifyMcpInstall,
} from '../../src/mcp-install.js';
import { validateRegistryPayload } from '../../src/registry.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { redactCliArgCredentials, redactSecretsText } from '../../src/redaction.js';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
const GITHUB = RAW_REGISTRY.mcps.find((m) => m.id === 'mcp-github');
const IS_WIN = process.platform === 'win32';
const planMcpInstall = (entry, opts = {}) => planMcpInstallRaw(entry, { platform: 'linux', ...opts });

let winStubDir = null;
if (IS_WIN) {
  winStubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-622-exe-'));
  for (const m of RAW_REGISTRY.mcps) {
    const cmd = m.mcpConfig?.command;
    if (typeof cmd === 'string') fs.writeFileSync(path.join(winStubDir, /\.exe$/i.test(cmd) ? cmd : `${cmd}.exe`), '');
  }
  process.once('exit', () => fs.rmSync(winStubDir, { recursive: true, force: true }));
}

function makeTempDir(t, prefix = 'hm-622-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function hm(homeDir, args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HM_CONFIG_DIR: path.join(homeDir, 'hm-config'),
    HM_CACHE_DIR: path.join(homeDir, 'hm-cache'),
    HM_BACKUP_DIR: path.join(homeDir, 'hm-backups'),
    NO_COLOR: '1',
    ...(winStubDir ? { PATH: `${winStubDir}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ''}` } : {}),
    ...extraEnv,
  };
  if (!Object.hasOwn(extraEnv, 'CODEX_HOME')) delete env.CODEX_HOME;
  if (!Object.hasOwn(extraEnv, 'XDG_CONFIG_HOME')) delete env.XDG_CONFIG_HOME;
  if (!Object.hasOwn(extraEnv, 'HM_OFFLINE')) delete env.HM_OFFLINE;
  return spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', shell: false });
}

async function runInstallInProcess(homeDir, argv, extraEnv = {}) {
  const ctx = createCliContext(parseCliArgs(['install', 'mcp-github', ...argv]));
  const out = [];
  const origLog = console.log;
  const origErr = console.error;
  const origCode = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  console.error = () => {};
  process.exitCode = 0;
  const entry = validateRegistryPayload(RAW_REGISTRY).mcps.find((m) => m.id === 'mcp-github');
  const binDir = path.join(homeDir, 'bin');
  const plantServerBin = () => {
    fs.mkdirSync(binDir, { recursive: true });
    const binFile = path.join(binDir, IS_WIN ? 'mcp-server-github.exe' : 'mcp-server-github');
    fs.writeFileSync(binFile, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  };
  const installEnv = { PATH: binDir, ...extraEnv };
  try {
    await cmdInstall(ctx, {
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
        plantServerBin();
        return { ok: true, code: 0 };
      },
      env: installEnv,
      verifySearchDirs: [],
      mcpInstall: {
        homeDir,
        env: installEnv,
      },
    });
    const text = out.join('\n').trim();
    return { exitCode: process.exitCode || 0, json: text ? JSON.parse(text) : null };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origCode;
  }
}

// ── 1. Shared path helper ─────────────────────────────────────────────────────

test('#622 resolveHarnessMcpPaths: defaults, env overrides, tilde, UNC rejection, explicit homeDir isolation', (t) => {
  const home = makeTempDir(t, 'hm-622-home-');
  const customCodex = makeTempDir(t, 'hm-622-codex-');
  const customXdg = makeTempDir(t, 'hm-622-xdg-');

  // Defaults (no env vars)
  const def = resolveHarnessMcpPaths({ homeDir: home, env: {} });
  assert.equal(def.codexConfig, path.join(home, '.codex', 'config.toml'));
  assert.equal(def.codexAuth, path.join(home, '.codex', 'auth.json'));
  assert.equal(def.codexOverride, false);
  assert.equal(def.opencodeConfig, path.join(home, '.config', 'opencode', 'opencode.json'));
  assert.equal(def.opencodeOverride, false);

  // Whitespace-only env values fall back to defaults
  const ws = resolveHarnessMcpPaths({ homeDir: home, env: { CODEX_HOME: '   ', XDG_CONFIG_HOME: '\t ' } });
  assert.equal(ws.codexConfig, path.join(home, '.codex', 'config.toml'));
  assert.equal(ws.opencodeConfig, path.join(home, '.config', 'opencode', 'opencode.json'));
  assert.equal(ws.codexOverride, false);
  assert.equal(ws.opencodeOverride, false);

  // Absolute overrides outside home
  const ov = resolveHarnessMcpPaths({ homeDir: home, env: { CODEX_HOME: customCodex, XDG_CONFIG_HOME: customXdg } });
  assert.equal(ov.codexConfig, path.join(customCodex, 'config.toml'));
  assert.equal(ov.codexAuth, path.join(customCodex, 'auth.json'));
  assert.equal(ov.codexOverride, true);
  assert.equal(ov.opencodeConfig, path.join(customXdg, 'opencode', 'opencode.json'));
  assert.equal(ov.opencodeOverride, true);

  // Tilde expansion against homeDir
  const tilde = resolveHarnessMcpPaths({ homeDir: home, env: { CODEX_HOME: '~/alt-codex', XDG_CONFIG_HOME: '~/alt-xdg' } });
  assert.equal(tilde.codexConfig, path.join(home, 'alt-codex', 'config.toml'));
  assert.equal(tilde.codexOverride, true);
  assert.equal(tilde.opencodeConfig, path.join(home, 'alt-xdg', 'opencode', 'opencode.json'));
  assert.equal(tilde.opencodeOverride, true);

  // Setting overrides to the exact default paths keeps override flags false
  const same = resolveHarnessMcpPaths({
    homeDir: home,
    env: { CODEX_HOME: path.join(home, '.codex'), XDG_CONFIG_HOME: path.join(home, '.config') },
  });
  assert.equal(same.codexOverride, false);
  assert.equal(same.opencodeOverride, false);

  // Remote/UNC paths are ignored and fall back to local defaults
  const unc = resolveHarnessMcpPaths({
    homeDir: home,
    env: { CODEX_HOME: '\\\\evil-host\\share\\codex', XDG_CONFIG_HOME: '//evil-host/share/xdg' },
  });
  assert.equal(unc.codexConfig, path.join(home, '.codex', 'config.toml'));
  assert.equal(unc.opencodeConfig, path.join(home, '.config', 'opencode', 'opencode.json'));
  assert.equal(unc.codexOverride, false);
  assert.equal(unc.opencodeOverride, false);

  // Explicit homeDir without env ignores ambient process.env CODEX_HOME & XDG_CONFIG_HOME
  const prevCodex = process.env.CODEX_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.CODEX_HOME = customCodex;
  process.env.XDG_CONFIG_HOME = customXdg;
  try {
    const isolated = resolveHarnessMcpPaths({ homeDir: home });
    assert.equal(isolated.codexConfig, path.join(home, '.codex', 'config.toml'));
    assert.equal(isolated.opencodeConfig, path.join(home, '.config', 'opencode', 'opencode.json'));
    assert.equal(isolated.codexOverride, false);
    assert.equal(isolated.opencodeOverride, false);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  }

  // Target path helper maps codex/opencode to env-safe labels and containment roots
  const codexTarget = MCP_INSTALL_TARGETS.find((x) => x.id === 'codex');
  const opencodeTarget = MCP_INSTALL_TARGETS.find((x) => x.id === 'opencode');
  const claudeTarget = MCP_INSTALL_TARGETS.find((x) => x.id === 'claude');
  const env = { CODEX_HOME: customCodex, XDG_CONFIG_HOME: customXdg };
  const cLoc = resolveMcpInstallTargetPath(codexTarget, { homeDir: home, env });
  const oLoc = resolveMcpInstallTargetPath(opencodeTarget, { homeDir: home, env });
  const clLoc = resolveMcpInstallTargetPath(claudeTarget, { homeDir: home, env });
  assert.equal(cLoc.absPath, path.join(customCodex, 'config.toml'));
  assert.equal(cLoc.rootDir, customCodex);
  assert.equal(cLoc.displayPath, '$CODEX_HOME/config.toml');
  assert.equal(oLoc.absPath, path.join(customXdg, 'opencode', 'opencode.json'));
  assert.equal(oLoc.rootDir, customXdg);
  assert.equal(oLoc.displayPath, '$XDG_CONFIG_HOME/opencode/opencode.json');
  assert.equal(clLoc.absPath, path.join(home, '.claude.json'));
  assert.equal(clLoc.rootDir, home);
  assert.equal(clLoc.displayPath, '~/.claude.json');
});

// ── 2. AC1: CODEX_HOME in scanner, hm mcp --json, hm discover, hm install, uninstall ──

test('#622 AC1: CODEX_HOME controls hm mcp --json, hm discover mcp --json, and hm install --harnesses codex', async (t) => {
  const home = makeTempDir(t, 'hm-622-home-');
  const customCodex = makeTempDir(t, 'hm-622-codex-');
  const customToml = path.join(customCodex, 'config.toml');
  const decoyToml = path.join(home, '.codex', 'config.toml');

  // Put a decoy server in ~/.codex/config.toml and a real server in $CODEX_HOME/config.toml
  put(decoyToml, '[mcp_servers.decoy_home]\ncommand = "node"\n');
  put(customToml, 'model = "o3"\n\n[mcp_servers.from_codex_home]\ncommand = "node"\n');

  // 1. Subprocess `hm mcp --json` lists $CODEX_HOME/config.toml, not ~/.codex/config.toml
  const mcpBefore = hm(home, ['mcp', '--json'], { HM_OFFLINE: '1', CODEX_HOME: customCodex });
  assert.equal(mcpBefore.status, 0, mcpBefore.stderr);
  const beforeServers = JSON.parse(mcpBefore.stdout).filter((s) => s.harnessId === 'codex');
  assert.equal(beforeServers.length, 1);
  assert.equal(beforeServers[0].name, 'from_codex_home');
  assert.equal(beforeServers[0].configPath, customToml);

  // 2. Subprocess `hm install mcp-github --harnesses codex --dry-run --json` detects and targets $CODEX_HOME
  const dryRun = hm(home, ['install', 'mcp-github', '--harnesses', 'codex', '--dry-run', '--json'], {
    CODEX_HOME: customCodex,
  });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const dryJson = JSON.parse(dryRun.stdout);
  assert.equal(dryJson.mcp.configure, true);
  assert.equal(dryJson.mcp.harnesses.length, 1);
  assert.equal(dryJson.mcp.harnesses[0].id, 'codex');
  assert.equal(dryJson.mcp.harnesses[0].status, 'add');
  assert.equal(dryJson.mcp.harnesses[0].path, '$CODEX_HOME/config.toml');
  assert.ok(!dryRun.stdout.includes(customCodex), 'dry-run JSON must not leak raw CODEX_HOME path');

  // 3. Install mcp-github --harnesses codex writes to $CODEX_HOME/config.toml (preserving existing content)
  const backupDir = path.join(home, 'hm-backups');
  const prevBackupDir = process.env.HM_BACKUP_DIR;
  process.env.HM_BACKUP_DIR = backupDir;
  let installed;
  try {
    installed = await runInstallInProcess(home, ['--harnesses', 'codex', '--yes', '--json'], { CODEX_HOME: customCodex });
  } finally {
    if (prevBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = prevBackupDir;
  }
  assert.equal(installed.exitCode, 0);
  assert.equal(installed.json.ok, true);
  assert.equal(installed.json.mcp.harnesses[0].status, 'added');
  assert.equal(installed.json.mcp.harnesses[0].configured, true);
  assert.equal(installed.json.mcp.harnesses[0].path, '$CODEX_HOME/config.toml');
  assert.ok(installed.json.mcp.backupId, 'pre-mutation backup must succeed for $CODEX_HOME/config.toml');

  const written = fs.readFileSync(customToml, 'utf8');
  assert.match(written, /model = "o3"/);
  assert.match(written, /\[mcp_servers\.from_codex_home\]/);
  assert.match(written, /\[mcp_servers\.github\]/);
  if (!IS_WIN) {
    assert.equal(fs.statSync(customToml).mode & 0o777, 0o600, '$CODEX_HOME/config.toml must be written 0600');
  }
  // ~/.codex/config.toml was never touched
  assert.equal(fs.readFileSync(decoyToml, 'utf8'), '[mcp_servers.decoy_home]\ncommand = "node"\n');

  // 4. Post-install `hm mcp --json` and `hm discover mcp --json` both see github in $CODEX_HOME/config.toml
  const mcpAfter = hm(home, ['mcp', '--json'], { HM_OFFLINE: '1', CODEX_HOME: customCodex });
  assert.equal(mcpAfter.status, 0, mcpAfter.stderr);
  const githubEntry = JSON.parse(mcpAfter.stdout).find((s) => s.name === 'github' && s.harnessId === 'codex');
  assert.ok(githubEntry, 'hm mcp --json must list newly installed github server from $CODEX_HOME/config.toml');
  assert.equal(githubEntry.configPath, customToml);

  const discAfter = hm(home, ['discover', 'mcp', '--limit', 'all', '--json'], { HM_OFFLINE: '1', CODEX_HOME: customCodex });
  assert.equal(discAfter.status, 0, discAfter.stderr);
  const discGithub = JSON.parse(discAfter.stdout).find((m) => m.id === 'mcp-github');
  assert.equal(discGithub.alreadyInstalled, true);
  assert.ok(discGithub.configuredHarnesses.includes('codex'));

  // 5. Uninstall removes from $CODEX_HOME/config.toml and preserves unrelated entries & decoy
  const unPlan = planMcpUninstall(GITHUB, { harnessIds: ['codex'], homeDir: home, env: { CODEX_HOME: customCodex } });
  assert.equal(unPlan.targets[0].status, 'remove');
  const unRes = await applyMcpUninstallPlan(unPlan, {
    homeDir: home,
    env: { CODEX_HOME: customCodex },
    snapshot: async (paths) => (assert.deepEqual(paths, [customToml]), 'snap-un'),
  });
  assert.equal(unRes.ok, true);
  assert.equal(unRes.targets[0].status, 'removed');
  const afterRemove = fs.readFileSync(customToml, 'utf8');
  assert.doesNotMatch(afterRemove, /\[mcp_servers\.github\]/);
  assert.match(afterRemove, /\[mcp_servers\.from_codex_home\]/);
  assert.equal(fs.readFileSync(decoyToml, 'utf8'), '[mcp_servers.decoy_home]\ncommand = "node"\n');
});

// ── 3. AC2: XDG_CONFIG_HOME in scanner, hm mcp --json, hm discover, hm install, uninstall ──

test('#622 AC2: XDG_CONFIG_HOME controls OpenCode read & write in scanner, hm mcp --json, and hm install', async (t) => {
  const home = makeTempDir(t, 'hm-622-home-');
  const customXdg = makeTempDir(t, 'hm-622-xdg-');
  const customOc = path.join(customXdg, 'opencode', 'opencode.json');
  const decoyOc = path.join(home, '.config', 'opencode', 'opencode.json');

  put(decoyOc, JSON.stringify({ mcp: { decoy_oc: { type: 'local', command: ['node'] } } }));
  put(customOc, JSON.stringify({ theme: 'dark', mcp: { from_xdg_home: { type: 'local', command: ['node'] } } }, null, 2));

  // 1. In-process scanHarnessConfigsAndMcps & scanEcosystem honor XDG_CONFIG_HOME
  const direct = scanHarnessConfigsAndMcps({ opts: { homeDir: home, env: { XDG_CONFIG_HOME: customXdg } } });
  const directOc = direct.mcpServers.filter((s) => s.harnessId === 'opencode');
  assert.equal(directOc.length, 1);
  assert.equal(directOc[0].name, 'from_xdg_home');
  assert.equal(directOc[0].configPath, customOc);
  const directCfg = direct.configs.find((c) => c.id === 'opencode');
  assert.equal(directCfg.primaryPath, customOc);

  const eco = scanEcosystem({ homeDir: home, env: { XDG_CONFIG_HOME: customXdg }, probeVersions: false, pathEnv: '' });
  assert.ok(eco.mcpServers.some((s) => s.name === 'from_xdg_home' && s.configPath === customOc));
  assert.ok(!eco.mcpServers.some((s) => s.name === 'decoy_oc'));

  // 2. Subprocess `hm mcp --json` lists $XDG_CONFIG_HOME/opencode/opencode.json, not ~/.config/opencode/opencode.json
  const mcpBefore = hm(home, ['mcp', '--json'], { HM_OFFLINE: '1', XDG_CONFIG_HOME: customXdg });
  assert.equal(mcpBefore.status, 0, mcpBefore.stderr);
  const beforeOc = JSON.parse(mcpBefore.stdout).filter((s) => s.harnessId === 'opencode');
  assert.equal(beforeOc.length, 1);
  assert.equal(beforeOc[0].name, 'from_xdg_home');
  assert.equal(beforeOc[0].configPath, customOc);

  // 3. Subprocess `hm install mcp-github --harnesses opencode --dry-run --json` detects & targets $XDG_CONFIG_HOME
  const dryRun = hm(home, ['install', 'mcp-github', '--harnesses', 'opencode', '--dry-run', '--json'], {
    XDG_CONFIG_HOME: customXdg,
  });
  assert.equal(dryRun.status, 0, dryRun.stderr);
  const dryJson = JSON.parse(dryRun.stdout);
  assert.equal(dryJson.mcp.harnesses.length, 1);
  assert.equal(dryJson.mcp.harnesses[0].id, 'opencode');
  assert.equal(dryJson.mcp.harnesses[0].status, 'add');
  assert.equal(dryJson.mcp.harnesses[0].path, '$XDG_CONFIG_HOME/opencode/opencode.json');
  assert.ok(!dryRun.stdout.includes(customXdg), 'dry-run JSON must not leak raw XDG_CONFIG_HOME path');

  // 4. Install mcp-github --harnesses opencode writes to $XDG_CONFIG_HOME/opencode/opencode.json
  const backupDir = path.join(home, 'hm-backups');
  const prevBackupDir = process.env.HM_BACKUP_DIR;
  process.env.HM_BACKUP_DIR = backupDir;
  let installed;
  try {
    installed = await runInstallInProcess(home, ['--harnesses', 'opencode', '--yes', '--json'], {
      XDG_CONFIG_HOME: customXdg,
    });
  } finally {
    if (prevBackupDir === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = prevBackupDir;
  }
  assert.equal(installed.exitCode, 0);
  assert.equal(installed.json.ok, true);
  assert.equal(installed.json.mcp.harnesses[0].status, 'added');
  assert.equal(installed.json.mcp.harnesses[0].configured, true);
  assert.equal(installed.json.mcp.harnesses[0].path, '$XDG_CONFIG_HOME/opencode/opencode.json');
  assert.ok(installed.json.mcp.backupId, 'pre-mutation backup must succeed for $XDG_CONFIG_HOME/opencode/opencode.json');

  const written = JSON.parse(fs.readFileSync(customOc, 'utf8'));
  assert.equal(written.theme, 'dark');
  assert.ok(written.mcp.from_xdg_home);
  assert.ok(written.mcp.github);
  if (!IS_WIN) {
    assert.equal(fs.statSync(customOc).mode & 0o777, 0o600, '$XDG_CONFIG_HOME/opencode/opencode.json must be written 0600');
  }
  // ~/.config/opencode/opencode.json was never touched
  const decoyParsed = JSON.parse(fs.readFileSync(decoyOc, 'utf8'));
  assert.equal(decoyParsed.mcp.github, undefined);

  // 5. Post-install `hm mcp --json` and `hm discover mcp --json` report github under OpenCode
  const mcpAfter = hm(home, ['mcp', '--json'], { HM_OFFLINE: '1', XDG_CONFIG_HOME: customXdg });
  assert.equal(mcpAfter.status, 0, mcpAfter.stderr);
  const githubOc = JSON.parse(mcpAfter.stdout).find((s) => s.name === 'github' && s.harnessId === 'opencode');
  assert.ok(githubOc, 'hm mcp --json must list newly installed github server from $XDG_CONFIG_HOME/opencode/opencode.json');
  assert.equal(githubOc.configPath, customOc);

  const discAfter = hm(home, ['discover', 'mcp', '--limit', 'all', '--json'], { HM_OFFLINE: '1', XDG_CONFIG_HOME: customXdg });
  assert.equal(discAfter.status, 0, discAfter.stderr);
  const discGithub = JSON.parse(discAfter.stdout).find((m) => m.id === 'mcp-github');
  assert.equal(discGithub.alreadyInstalled, true);
  assert.ok(discGithub.configuredHarnesses.includes('opencode'));

  // 6. Uninstall removes from $XDG_CONFIG_HOME/opencode/opencode.json and preserves unrelated entries & decoy
  const unPlan = planMcpUninstall(GITHUB, { harnessIds: ['opencode'], homeDir: home, env: { XDG_CONFIG_HOME: customXdg } });
  assert.equal(unPlan.targets[0].status, 'remove');
  const unRes = await applyMcpUninstallPlan(unPlan, {
    homeDir: home,
    env: { XDG_CONFIG_HOME: customXdg },
    snapshot: async (paths) => (assert.deepEqual(paths, [customOc]), 'snap-oc-un'),
  });
  assert.equal(unRes.ok, true);
  assert.equal(unRes.targets[0].status, 'removed');
  const afterRemove = JSON.parse(fs.readFileSync(customOc, 'utf8'));
  assert.equal(afterRemove.mcp.github, undefined);
  assert.ok(afterRemove.mcp.from_xdg_home);
  assert.equal(afterRemove.theme, 'dark');
});

// ── 4. Edge cases: detection without ~/.codex or ~/.config/opencode, concurrent edit, symlinks ──

test('#622 edge cases: detection when default dirs absent, concurrent retry, and symlink refusal under overrides', async (t) => {
  const home = makeTempDir(t, 'hm-622-edge-home-');
  const customCodex = makeTempDir(t, 'hm-622-edge-codex-');
  const customXdg = makeTempDir(t, 'hm-622-edge-xdg-');
  fs.mkdirSync(path.join(customXdg, 'opencode'), { recursive: true });
  const env = { CODEX_HOME: customCodex, XDG_CONFIG_HOME: customXdg };

  // Detect codex & opencode solely from override directories (no ~/.codex or ~/.config/opencode)
  const detected = detectMcpInstallHarnesses({ homeDir: home, env });
  assert.equal(detected.find((h) => h.id === 'codex').detected, true);
  assert.equal(detected.find((h) => h.id === 'codex').path, '$CODEX_HOME/config.toml');
  assert.equal(detected.find((h) => h.id === 'opencode').detected, true);
  assert.equal(detected.find((h) => h.id === 'opencode').path, '$XDG_CONFIG_HOME/opencode/opencode.json');

  // Concurrent edit on $CODEX_HOME/config.toml re-plans against $CODEX_HOME (not ~/.codex) and preserves both
  const codexFile = path.join(customCodex, 'config.toml');
  put(codexFile, 'model = "o3"\n');
  const plan = planMcpInstall(GITHUB, { harnessIds: ['codex'], homeDir: home, env });
  const res = await applyMcpInstallPlan(plan, {
    homeDir: home,
    env,
    snapshot: async () => {
      put(codexFile, 'model = "o4-mini"\n');
      return 'snap-retry';
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.targets[0].status, 'added');
  const finalToml = fs.readFileSync(codexFile, 'utf8');
  assert.match(finalToml, /model = "o4-mini"/);
  assert.match(finalToml, /\[mcp_servers\.github\]/);
  assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false);

  // Verify post-install rescan with env override
  const verified = await verifyMcpInstall(new Set(['github']), ['codex'], { homeDir: home, env });
  assert.deepEqual(verified, ['codex']);

  // Creating $XDG_CONFIG_HOME/opencode/opencode.json when $XDG_CONFIG_HOME does not exist yet
  const freshXdg = path.join(makeTempDir(t, 'hm-622-fresh-'), 'new-xdg');
  const freshPlan = planMcpInstall(GITHUB, { harnessIds: ['opencode'], homeDir: home, env: { XDG_CONFIG_HOME: freshXdg } });
  const freshRes = await applyMcpInstallPlan(freshPlan, {
    homeDir: home,
    env: { XDG_CONFIG_HOME: freshXdg },
    snapshot: async (paths) => (assert.deepEqual(paths, []), null),
  });
  assert.equal(freshRes.ok, true);
  assert.equal(freshRes.targets[0].status, 'added');
  assert.ok(JSON.parse(fs.readFileSync(path.join(freshXdg, 'opencode', 'opencode.json'), 'utf8')).mcp.github);

  // Symlinked config inside override directory is refused (POSIX)
  if (!IS_WIN) {
    const symXdg = makeTempDir(t, 'hm-622-sym-xdg-');
    const realFile = path.join(home, 'real-oc.json');
    put(realFile, '{}');
    fs.mkdirSync(path.join(symXdg, 'opencode'), { recursive: true });
    fs.symlinkSync(realFile, path.join(symXdg, 'opencode', 'opencode.json'));
    const symPlan = planMcpInstall(GITHUB, { harnessIds: ['opencode'], homeDir: home, env: { XDG_CONFIG_HOME: symXdg } });
    assert.equal(symPlan.targets[0].status, 'error');
    assert.equal(fs.readFileSync(realFile, 'utf8'), '{}');
  }
});

// ── 5. AC3: redactSecretsText('--password=x') and chained-redaction bracket hygiene ──

test('#622 AC3: redactSecretsText never emits extra closing brackets on flags, assignments, or URLs', () => {
  assert.equal(redactSecretsText('--password=x'), '--password=[REDACTED]');
  assert.equal(redactSecretsText('cmd --password=x'), 'cmd --password=[REDACTED]');
  assert.equal(redactSecretsText('cmd --password x'), 'cmd --password [REDACTED]');
  assert.equal(redactSecretsText('--token=abc'), '--token=[REDACTED]');
  assert.equal(redactSecretsText('PASSWORD=x'), 'PASSWORD=[REDACTED]');
  assert.equal(redactSecretsText('token: abc'), 'token: [REDACTED]');
  assert.equal(redactSecretsText('cmd --proxy-user=alice:secret'), 'cmd --proxy-user=[REDACTED]');
  assert.equal(redactSecretsText(`cmd --token=ghp_${'a'.repeat(20)}`), 'cmd --token=[REDACTED]');
  assert.equal(redactSecretsText('https://example.com?token=secret123&page=1'), 'https://example.com/?token=[REDACTED]&page=1');
  assert.equal(redactSecretsText(`curl -bkey=ghp_${'a'.repeat(20)}`), 'curl -b[REDACTED]');

  // Surrounding brackets are preserved without adding extra ones
  assert.equal(redactSecretsText('[--password=x]'), '[--password=[REDACTED]]');

  // Secrets appended after a fake [REDACTED] prefix are still fully redacted
  assert.equal(redactSecretsText('cmd --password=[REDACTED]secret'), 'cmd --password=[REDACTED]');
  assert.equal(redactCliArgCredentials('--password=[REDACTED]'), '--password=[REDACTED]');
  assert.equal(redactCliArgCredentials('--password=[REDACTED]secret'), '--password=[REDACTED]');

  // Idempotent across repeated calls
  assert.equal(redactSecretsText(redactSecretsText('--password=x')), '--password=[REDACTED]');
  assert.equal(redactSecretsText('--password=[REDACTED]'), '--password=[REDACTED]');

  // describeMcpServer uses redactSecretsText and must not emit [REDACTED]]
  assert.equal(
    describeMcpServer({ transport: 'stdio', command: 'srv', args: ['--password=secret'] }, '/h/user'),
    'srv --password=[REDACTED]'
  );
});
