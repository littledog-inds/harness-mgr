// #631: wire catalog LSPs into OpenCode / Claude Code, Doctor lsp-unwired, hardened lsp-broken, health probes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { CATALOG_LSP_WIRING, openCodeConfigPaths, mergeOpenCodeLspBlocks } from '../../src/ecosystem/lsp-wiring.js';
import { applyLspInstallPlan, parseLspHarnessList, planLspInstall, verifyLspInstall } from '../../src/lsp-install.js';
import { scanLsps } from '../../src/ecosystem/lsps.js';
import { collectLspUnwiredItems } from '../../src/doctor/lsp-unwired.js';
import { applyDoctorFix, planDoctorFix } from '../../src/doctor-fixers.js';
import { validateRegistryPayload } from '../../src/registry.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { cmdInstall } from '../../src/cli/packages.js';

const IS_WIN = process.platform === 'win32';
const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const RAW_REGISTRY = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
const posixOnly = IS_WIN && 'uses POSIX shell-script stand-ins for language servers';

function tmp(t, prefix = 'hm-631-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}
const put = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** An executable stand-in for a language server: prints `out`, exits with `code`. */
function fakeBin(dir, name, { out = `${name} 1.2.3`, code = 0 } = {}) {
  const file = path.join(dir, name);
  put(file, `#!/bin/sh\necho "${out}"\nexit ${code}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}
const ocPath = (home) => path.join(home, '.config', 'opencode', 'opencode.json');
const claudePaths = (home) => ({
  plugin: path.join(home, '.claude', 'hm-lsp', 'plugins', 'hm-lsp', '.claude-plugin', 'plugin.json'),
  marketplace: path.join(home, '.claude', 'hm-lsp', '.claude-plugin', 'marketplace.json'),
  settings: path.join(home, '.claude', 'settings.json'),
});
const GOPLS = { id: 'lsp-gopls', name: 'gopls' };
function setup(t) {
  const home = tmp(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, bin, env: { PATH: bin } };
}

test('every catalog LSP has bundled wiring whose command is its checkCmd', () => {
  for (const l of RAW_REGISTRY.lsps) {
    const w = CATALOG_LSP_WIRING[l.id];
    assert.ok(w, `${l.id} has wiring`);
    assert.equal(w.command, l.checkCmd, l.id);
    assert.ok(Object.keys(w.extensions).length > 0 && Object.keys(w.extensions).every((e) => e.startsWith('.')), l.id);
  }
  assert.deepEqual(parseLspHarnessList('claude-code, OpenCode,nope'), { ids: ['claude', 'opencode'], unknown: ['nope'] });
});

test('install wiring writes OpenCode lsp and the Claude Code plugin (0600), backs up existing files once', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  fakeBin(bin, 'gopls');
  put(ocPath(home), JSON.stringify({ $schema: 'https://opencode.ai/config.json', theme: 'x' }));
  put(claudePaths(home).settings, JSON.stringify({ model: 'opus' }));
  const plan = planLspInstall(GOPLS, { harnessIds: ['opencode', 'claude'], homeDir: home, env, binDirs: [bin] });
  assert.equal(plan.ok, true, plan.error);
  assert.deepEqual(plan.targets.map((x) => x.status), ['add', 'add']);
  const snaps = [];
  const res = await applyLspInstallPlan(plan, { snapshot: async (p) => (snaps.push(p), 'snap-1') });
  assert.equal(res.ok, true);
  assert.equal(res.backupId, 'snap-1');
  assert.deepEqual(snaps, [[ocPath(home), claudePaths(home).settings]]);
  assert.deepEqual(res.targets.map((x) => x.status), ['added', 'added']);
  assert.ok(!JSON.stringify(res).includes(home), 'output never names the home directory');

  const oc = readJson(ocPath(home));
  assert.equal(oc.theme, 'x');
  assert.deepEqual(oc.lsp.gopls, { command: ['gopls'], extensions: ['.go'] });
  const cp = claudePaths(home);
  assert.deepEqual(readJson(cp.plugin).lspServers.gopls, { command: 'gopls', extensionToLanguage: { '.go': 'go' } });
  assert.equal(readJson(cp.marketplace).plugins[0].source, './plugins/hm-lsp');
  const settings = readJson(cp.settings);
  assert.equal(settings.model, 'opus');
  assert.equal(settings.enabledPlugins['hm-lsp@hm-local'], true);
  assert.deepEqual(settings.extraKnownMarketplaces['hm-local'].source, { source: 'directory', path: path.join(home, '.claude', 'hm-lsp') });
  for (const f of [ocPath(home), cp.plugin, cp.marketplace, cp.settings]) assert.equal(fs.statSync(f).mode & 0o777, 0o600, f);

  assert.deepEqual(await verifyLspInstall('gopls', ['opencode', 'claude'], { homeDir: home, env }), ['opencode', 'claude']);
  const again = planLspInstall(GOPLS, { harnessIds: ['opencode', 'claude'], homeDir: home, env, binDirs: [bin] });
  assert.deepEqual(again.targets.map((x) => x.status), ['unchanged', 'unchanged']);

  // The scanner sees both harnesses as wired.
  const rec = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, useVersionCache: false }).find((r) => r.id === 'lsp-gopls');
  assert.deepEqual(rec.configuredIn.sort(), ['Claude Code', 'OpenCode']);
});

test('install wiring: conflicts are kept unless forced, off-PATH binaries use an absolute path, bad configs refuse', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  const goBin = path.join(home, 'go', 'bin');
  fakeBin(goBin, 'gopls');
  put(ocPath(home), JSON.stringify({ lsp: { gopls: { command: ['/old/gopls'] } } }));
  const opts = { harnessIds: ['opencode'], homeDir: home, env };
  const plan = planLspInstall(GOPLS, opts);
  assert.equal(plan.targets[0].status, 'conflict');
  assert.equal(plan.targets[0].existing, '/old/gopls');
  const before = fs.readFileSync(ocPath(home), 'utf8');
  await applyLspInstallPlan(plan, { snapshot: async () => assert.fail('no write, no backup') });
  assert.equal(fs.readFileSync(ocPath(home), 'utf8'), before);

  const forced = planLspInstall(GOPLS, { ...opts, force: true });
  assert.equal(forced.targets[0].status, 'replace');
  assert.equal(forced.command, '~/go/bin/gopls', 'off PATH: absolute path, shown with ~');
  await applyLspInstallPlan(forced, { snapshot: async () => 'b' });
  assert.deepEqual(readJson(ocPath(home)).lsp.gopls.command, [path.join(goBin, 'gopls')]);

  put(ocPath(home), '{ // comment\n "lsp": {} }');
  assert.match(planLspInstall(GOPLS, opts).targets[0].reason, /comments/);
  put(ocPath(home), JSON.stringify({ lsp: false }));
  assert.equal(planLspInstall(GOPLS, opts).targets[0].status, 'unsupported');
  put(ocPath(home), JSON.stringify({ lsp: { go: { command: ['gopls'] } } }));
  assert.equal(planLspInstall(GOPLS, opts).targets[0].status, 'present');

  fs.rmSync(goBin, { recursive: true });
  const missing = planLspInstall(GOPLS, { ...opts, binDirs: [bin] });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'LSP_BINARY_NOT_FOUND');
  assert.equal(planLspInstall({ id: 'lsp-nope' }, opts).code, 'NO_LSP_WIRING');
});

test('a failed backup aborts before any LSP config write', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  fakeBin(bin, 'gopls');
  put(ocPath(home), '{}');
  const plan = planLspInstall(GOPLS, { harnessIds: ['opencode'], homeDir: home, env, binDirs: [bin] });
  await assert.rejects(applyLspInstallPlan(plan, { snapshot: async () => { throw new Error('disk full'); } }), /disk full/);
  assert.equal(fs.readFileSync(ocPath(home), 'utf8'), '{}');
});

test('OpenCode detection reads opencode.jsonc, OPENCODE_CONFIG and project configs in merge order', (t) => {
  const home = tmp(t);
  const proj = path.join(tmp(t), 'repo');
  fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
  const sub = path.join(proj, 'pkg');
  put(path.join(home, '.config', 'opencode', 'opencode.jsonc'), '// c\n{ "lsp": { "a": { "command": ["a-ls"] }, "b": { "command": ["b-old"] } } }');
  const custom = path.join(home, 'custom.json');
  put(custom, JSON.stringify({ lsp: { b: { command: ['b-ls'] } } }));
  put(path.join(proj, 'opencode.json'), JSON.stringify({ lsp: { c: { command: ['c-ls'] } } }));
  put(path.join(sub, 'opencode.jsonc'), '{ "lsp": { "d": { "command": ["d-ls"] } } }');
  const paths = openCodeConfigPaths({ homeDir: home, cwd: sub, env: { OPENCODE_CONFIG: custom } });
  assert.deepEqual(paths, [path.join(home, '.config', 'opencode', 'opencode.jsonc'), custom, path.join(proj, 'opencode.json'), path.join(sub, 'opencode.jsonc')]);
  const { blocks } = mergeOpenCodeLspBlocks(paths);
  assert.deepEqual([...blocks.keys()].sort(), ['a', 'b', 'c', 'd']);
  assert.deepEqual(blocks.get('b').cfg.command, ['b-ls']);
  assert.equal(blocks.get('b').configPath, custom);

  const recs = scanLsps({ homeDir: home, pathEnv: '', env: { OPENCODE_CONFIG: custom }, cwd: sub, useVersionCache: false, registry: { lsps: [] } });
  const ids = recs.map((r) => r.id).sort();
  assert.deepEqual(ids, ['lsp-cfg-opencode-a', 'lsp-cfg-opencode-b', 'lsp-cfg-opencode-c', 'lsp-cfg-opencode-d']);
  assert.equal(recs.find((r) => r.id === 'lsp-cfg-opencode-c').configPath, path.join(proj, 'opencode.json'));
  assert.ok(recs.every((r) => r.broken && r.configFormat === 'opencode'));
});

test('health probe: a binary that exits non-zero without a version is broken (rustup proxy)', { skip: posixOnly }, async (t) => {
  const home = tmp(t);
  const bin = path.join(home, 'bin');
  const cwd = tmp(t);
  fakeBin(bin, 'rust-analyzer', { out: "error: Unknown binary 'rust-analyzer' in official toolchain 'stable'", code: 1 });
  fakeBin(bin, 'clangd', { out: 'clangd version 19.1.0' });
  const registry = { lsps: RAW_REGISTRY.lsps.filter((l) => l.id === 'lsp-rust-analyzer' || l.id === 'lsp-clangd') };
  // Test exit status and version parsing independently of the interactive 1.5s timeout.
  const base = {
    homeDir: home, pathEnv: bin, env: { PATH: bin }, cwd, registry,
    useVersionCache: false, skipCacheWrite: true, versionTimeoutMs: 5000,
  };
  const unprobed = scanLsps(base);
  assert.ok(unprobed.every((r) => r.status === 'ok'), 'no probe: no health verdict');
  const recs = scanLsps({ ...base, probeVersions: true });
  const ra = recs.find((r) => r.id === 'lsp-rust-analyzer');
  assert.equal(ra.status, 'broken');
  assert.equal(ra.broken, true);
  assert.match(ra.healthError, /^exit code 1: error: Unknown binary 'rust-analyzer'/);
  const cl = recs.find((r) => r.id === 'lsp-clangd');
  assert.equal(cl.status, 'ok');
  assert.equal(cl.version, '19.1.0');

  // The async probe (TUI / hm ecosystem) gives the same verdict.
  const { probeLspVersionsAsync } = await import('../../src/ecosystem/lsps.js');
  const fresh = scanLsps(base);
  await probeLspVersionsAsync(fresh, base);
  assert.equal(fresh.find((r) => r.id === 'lsp-rust-analyzer').status, 'broken');
  assert.equal(fresh.find((r) => r.id === 'lsp-clangd').status, 'ok');
  assert.equal(fresh.find((r) => r.id === 'lsp-clangd').version, '19.1.0');

  // Doctor words the finding as a failed health check.
  const { checkEcosystemHealth } = await import('../../src/doctor/ecosystem-health.js');
  const item = checkEcosystemHealth({ lsps: recs }, { homeDir: home }).items.find((i) => i.kind === 'lsp-broken');
  assert.equal(item.subtitle, 'failed health check');
  assert.match(item.detail, /version check failed/);
});

test('Doctor lsp-unwired: detects an unwired catalog LSP and its Tier 2 fix wires it after a backup', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  fakeBin(bin, 'gopls');
  put(ocPath(home), '{}');
  const lsps = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, useVersionCache: false });
  const items = collectLspUnwiredItems(lsps, { homeDir: home });
  const item = items.find((i) => i.key === 'lsp-unwired:lsp-gopls');
  assert.ok(item, 'unwired gopls reported');
  assert.equal(item.severity, 'warn');
  assert.deepEqual(item.missingHarnesses, ['opencode', 'claude']);
  assert.equal(collectLspUnwiredItems(lsps, { homeDir: tmp(t) }).length, 0, 'no detected harness: nothing to report');

  const plan = await planDoctorFix(item, { homeDir: home, env });
  assert.equal(plan.status, 'planned', plan.reason);
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.ok(plan.previewLines.some((l) => l.startsWith('OpenCode: add')));
  const backups = [];
  const res = await applyDoctorFix(plan, { homeDir: home, env, createBackup: (action, paths) => (backups.push([action, paths]), { ok: true, snapshot: { id: 'b-1' } }) });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status, 'applied');
  assert.deepEqual(backups, [['doctor-fix-lsp-unwired', [ocPath(home)]]]);
  assert.deepEqual(readJson(ocPath(home)).lsp.gopls.command, ['gopls']);
  const after = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, useVersionCache: false });
  // Only gopls: a real language server in /usr/bin (for example clangd) may also be listed.
  assert.equal(collectLspUnwiredItems(after, { homeDir: home }).filter((i) => i.key === 'lsp-unwired:lsp-gopls').length, 0);

  // A failed backup writes nothing.
  const home2 = setup(t);
  fakeBin(home2.bin, 'gopls');
  put(ocPath(home2.home), '{}');
  const item2 = collectLspUnwiredItems(scanLsps({ homeDir: home2.home, pathEnv: home2.bin, env: home2.env, cwd: home2.home, useVersionCache: false }), { homeDir: home2.home }).find((i) => i.key === 'lsp-unwired:lsp-gopls');
  const plan2 = await planDoctorFix(item2, { homeDir: home2.home, env: home2.env });
  const failed = await applyDoctorFix(plan2, { homeDir: home2.home, env: home2.env, createBackup: () => ({ ok: false, error: 'disk full' }) });
  assert.equal(failed.ok, false);
  assert.equal(fs.readFileSync(ocPath(home2.home), 'utf8'), '{}');
});

test('Doctor lsp-broken: rewrites a stale OpenCode command path and rescans', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  fakeBin(bin, 'gopls');
  put(ocPath(home), JSON.stringify({ lsp: { go: { command: ['/gone/gopls', 'serve'], env: { X: '1' } } } }, null, 2));
  const rec = scanLsps({ homeDir: home, pathEnv: bin, env, cwd: home, useVersionCache: false }).find((r) => r.id === 'lsp-cfg-opencode-go');
  assert.equal(rec.broken, true);
  const item = { key: 'lsp-broken:lsp-cfg-opencode-go', kind: 'lsp-broken', title: 'LSP go', lsp: rec };
  const plan = await planDoctorFix(item, { homeDir: home, env });
  assert.equal(plan.status, 'planned', plan.reason);
  assert.equal(plan.fixMode, 'rewrite');
  assert.ok(plan.previewLines.includes('- command: /gone/gopls'));
  assert.ok(plan.previewLines.includes('+ command: gopls'));
  const res = await applyDoctorFix(plan, { homeDir: home, env, createBackup: () => ({ ok: true, snapshot: { id: 'b-2' } }) });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.rescan.healthy, true);
  const go = readJson(ocPath(home)).lsp.go;
  assert.deepEqual(go.command, ['gopls', 'serve'], 'args kept');
  assert.deepEqual(go.env, { X: '1' }, 'other settings kept');
  assert.equal(fs.statSync(ocPath(home)).mode & 0o777, 0o600);
});

test('Doctor lsp-broken: never writes an absolute machine path into a project opencode.json', { skip: posixOnly }, async (t) => {
  const { home, env } = setup(t);
  const goBin = path.join(home, 'go', 'bin');
  fakeBin(goBin, 'gopls');
  const proj = tmp(t);
  fs.mkdirSync(path.join(proj, '.git'));
  const cfg = path.join(proj, 'opencode.json');
  put(cfg, JSON.stringify({ lsp: { go: { command: ['/gone/gopls'] } } }));
  const rec = scanLsps({ homeDir: home, pathEnv: env.PATH, env, cwd: proj, useVersionCache: false }).find((r) => r.id === 'lsp-cfg-opencode-go');
  assert.equal(rec.configPath, cfg);
  const plan = await planDoctorFix({ key: 'lsp-broken:go', kind: 'lsp-broken', title: 'LSP go', lsp: rec }, { homeDir: home, env, cwd: proj });
  assert.equal(plan.status, 'skipped');
  assert.match(plan.reason, /project file/);
  assert.match(fs.readFileSync(cfg, 'utf8'), /\/gone\/gopls/);
});

test('Doctor lsp-broken: installs a missing prerequisite first; custom LSPs get guidance', async (t) => {
  const home = tmp(t);
  const item = { key: 'lsp-broken:lsp-gopls', kind: 'lsp-broken', title: 'LSP gopls', lsp: { id: 'lsp-gopls', name: 'gopls', command: 'gopls' } };
  const plan = await planDoctorFix(item, {
    homeDir: home,
    platform: 'darwin',
    hasBrew: true,
    brewCmd: 'brew',
    resolveInstallerCommand: (cmd) => ({ ok: cmd !== 'go' }),
  });
  assert.equal(plan.status, 'planned', plan.reason);
  assert.equal(plan.installAction.cmd, 'go');
  assert.ok(plan.prereqAction?.cmd, 'prerequisite installer planned');
  assert.match(plan.previewLines[0], /^Prereq: .*\(go is missing\)/);
  const ran = [];
  const res = await applyDoctorFix(plan, {
    homeDir: home,
    resolveInstallerCommand: () => ({ ok: true }),
    runCommand: async (cmd, args) => (ran.push([cmd, ...args].join(' ')), { ok: true, code: 0 }),
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(ran.length, 2);
  assert.equal(ran[1], 'go install golang.org/x/tools/gopls@latest');
  assert.notEqual(ran[0], ran[1]);

  const failedPre = await applyDoctorFix(plan, { homeDir: home, runCommand: async () => ({ ok: false, code: 1, error: 'boom' }) });

  // The prerequisite is installed but its bin directory is not on PATH yet: ask for a new shell.
  const ran2 = [];
  const rerun = await applyDoctorFix(plan, {
    homeDir: home,
    resolveInstallerCommand: () => ({ ok: false }),
    runCommand: async (cmd, args) => (ran2.push([cmd, ...args].join(' ')), { ok: true, code: 0 }),
  });
  assert.equal(rerun.status, 'applied');
  assert.equal(rerun.needsRerun, true);
  assert.equal(ran2.length, 1, 'only the prerequisite ran');
  assert.match(rerun.message, /open a new shell and run Doctor again/);
  assert.equal(failedPre.ok, false);
  assert.match(failedPre.error, /^Prerequisite install failed/);

  const custom = {
    key: 'lsp-broken:lsp-cfg-opencode-foo',
    kind: 'lsp-broken',
    title: 'LSP foo',
    lsp: { id: 'lsp-cfg-opencode-foo', name: 'foo LSP (foo-ls)', command: 'foo-ls', configKey: 'foo', configFormat: 'opencode', configPath: ocPath(home), broken: true },
  };
  const customPlan = await planDoctorFix(custom, { homeDir: home, env: { PATH: '' } });
  assert.equal(customPlan.status, 'skipped');
  assert.match(customPlan.reason, /not in the hm catalog/);
  assert.ok(customPlan.remediationSteps.some((s) => s.includes('"disabled": true on lsp.foo in ~/.config/opencode/opencode.json')));
});

// ── CLI: hm install <lsp> ─────────────────────────────────────────────────────

async function runInstall(home, env, argv, { alreadyInstalled = false } = {}) {
  const entry = validateRegistryPayload(RAW_REGISTRY).lsps.find((m) => m.id === 'lsp-gopls');
  const prevExit = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const guardCalls = [];
  let installs = 0;
  console.log = (...a) => out.push(a.join(' '));
  console.error = () => {};
  try {
    await cmdInstall(createCliContext(parseCliArgs(['install', 'lsp-gopls', ...argv])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
      ecosystem: { scanEcosystemAsync: async () => ({}) },
      registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
      discover: {
        buildDiscoverCatalog: () => [{ ...entry, discoverKind: 'lsp', alreadyInstalled, activePath: alreadyInstalled ? path.join(env.PATH, 'gopls') : undefined, defaultInstall: entry.install }],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
      },
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      installDiscoverHarness: async () => (installs++, { ok: true, code: 0 }),
      verifyInstall: false,
      lspInstall: { homeDir: home, env, guardPreMutation: async (_ctx, action, paths) => (guardCalls.push([action, paths]), 'snap-1') },
    });
    return { exitCode: process.exitCode, json: JSON.parse(out.join('\n')), guardCalls, installs };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
}

test('hm install <lsp> --yes --json installs, then wires the server; already installed still wires', { skip: posixOnly }, async (t) => {
  const { home, bin, env } = setup(t);
  fakeBin(bin, 'gopls');
  put(ocPath(home), '{}');
  const r = await runInstall(home, env, ['--yes', '--json']);
  assert.equal(r.installs, 1);
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.lsp.serverName, 'gopls');
  assert.deepEqual(r.json.lsp.harnesses.map((h) => [h.id, h.status, h.configured]), [
    ['opencode', 'added', true],
    ['claude', 'added', true],
  ]);
  assert.deepEqual(r.guardCalls, [['install', [ocPath(home)]]]);

  const home2 = setup(t);
  fakeBin(home2.bin, 'gopls');
  const again = await runInstall(home2.home, home2.env, ['--harnesses', 'opencode', '--json'], { alreadyInstalled: true });
  assert.equal(again.installs, 0, 'no reinstall');
  assert.equal(again.json.alreadyInstalled, true);
  assert.deepEqual(again.json.lsp.harnesses.map((h) => [h.id, h.status]), [['opencode', 'added']]);
  assert.equal(fs.existsSync(claudePaths(home2.home).plugin), false);

  const none = await runInstall(home, env, ['--no-configure', '--json']);
  assert.deepEqual(none.json.lsp, { configure: false, reason: 'no-configure', harnesses: [] });
  assert.deepEqual(none.guardCalls, []);
});

test('CLI: hm install <lsp> --dry-run previews wiring and validates --harnesses', (t) => {
  const home = tmp(t);
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HM_CONFIG_DIR: path.join(home, 'hm-config'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
  };
  delete env.HM_OFFLINE;
  const hm = (argv) => spawnSync(process.execPath, [BIN, ...argv], { shell: false, encoding: 'utf8', env, timeout: 60_000 });
  const dry = hm(['install', 'lsp-gopls', '--dry-run', '--json', '--force']);
  assert.equal(dry.status, 0, dry.stderr);
  const out = JSON.parse(dry.stdout);
  assert.equal(out.lsp.configure, true);
  assert.deepEqual(out.lsp.harnesses.map((h) => h.id), ['opencode']);
  assert.ok(!dry.stdout.includes(home));
  assert.equal(fs.existsSync(ocPath(home)), false, 'dry run writes nothing');

  const bad = hm(['install', 'lsp-gopls', '--harnesses', 'codex', '--dry-run']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Code: INVALID_OPTION/);
  const notDetected = hm(['install', 'lsp-gopls', '--harnesses', 'claude', '--dry-run']);
  assert.equal(notDetected.status, 1);
  assert.match(notDetected.stderr, /Code: HARNESS_NOT_DETECTED/);
});
