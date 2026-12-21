import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as api from '../../src/api.js';
import {
  JSON_SCHEMA_VERSION,
  CLI_JSON_CONTRACTS,
  CLI_JSON_COMMAND_NAMES,
  validateCliJsonPayload,
  validateApiEnvelope,
} from '../../src/json-contracts.js';
import { getEffectiveCatalog } from '../../src/catalog.js';
import { loadBundledRegistry, writeCachedRemoteRegistry } from '../../src/registry.js';
import { writeVersionCache } from '../../src/versions.js';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { getCacheWipeLockPath } from '../../src/fs-safe.js';
import { isolateWindowsCoordProfile } from '../helpers/coord-ancestors.js';
import { cmdWsl } from '../../src/cli/status.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';

const EXPECTED_API_FUNCTIONS = [
  'scanStatus',
  'scanEcosystem',
  'runDoctor',
  'listDiscoverCatalog',
  'checkVersions',
  'listProcesses',
  'listBackups',
  'createBackup',
  'diffBackup',
  'restoreBackup',
  'loadConfig',
  'saveConfig',
];

const EXPECTED_CLI_JSON_COMMANDS = [
  'data',
  'status',
  'doctor',
  'discover',
  'ecosystem',
  'mcp',
  'skills',
  'lsp',
  'rules',
  'hooks',
  'shell',
  'statusline',
  'errors',
  'backup',
  'ps',
  'wsl',
  'sessions',
  'config',
  'setup',
  'error',
];

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function writeOfflineFetchStub(dir) {
  const stubPath = path.join(dir, 'offline-fetch-stub.mjs');
  const src = `
globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  throw new Error('offline test stub blocked network request: ' + url);
};
`;
  fs.writeFileSync(stubPath, src, 'utf8');
  return pathToFileURL(stubPath).href;
}

function seedSandboxCaches(cacheDir, registryUrl = LOOPBACK_REGISTRY_URL) {
  const now = Math.trunc(Date.now());
  fs.mkdirSync(cacheDir, { recursive: true });
  const versionCache = { schemaVersion: 2, installedById: {} };
  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        versionCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }
  writeVersionCache(versionCache, { cacheDir });
  writeCachedRemoteRegistry(loadBundledRegistry(), registryUrl, now, cacheDir);
}

function createSandbox(prefix = 'hm-api-275-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');
  const backupDir = path.join(tmp, 'backups');

  for (const d of [home, xdgConfig, xdgCache, appdata, localappdata, work, backupDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');
  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, registryUrl: LOOPBACK_REGISTRY_URL }, null, 2),
    'utf8'
  );

  // Seed representative ecosystem fixtures inside sandbox only (rules, MCP, skill, hook)
  fs.writeFileSync(path.join(work, 'CLAUDE.md'), '# Project Instructions\n\nKeep tests isolated.\n', 'utf8');
  fs.writeFileSync(
    path.join(work, '.mcp.json'),
    JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['-v'] } } }, null, 2),
    'utf8'
  );
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ok' }] }],
        },
      },
      null,
      2
    ),
    'utf8'
  );
  const skillDir = path.join(home, '.agents', 'skills', 'demo-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Sandbox demo skill\nversion: 1.0.0\n---\n\n# Demo Skill\n',
    'utf8'
  );

  seedSandboxCaches(cacheDir, LOOPBACK_REGISTRY_URL);
  const offlineStubUrl = writeOfflineFetchStub(tmp);

  const env = withNoAutoBackup({
    PATH: buildMinimalPath(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    HM_CONFIG_DIR: configDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    CI: '1',
  });
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }

  return {
    tmp,
    home,
    appdata,
    localappdata,
    work,
    configDir,
    cacheDir,
    backupDir,
    offlineStubUrl,
    env,
    cleanup() {
      rmTemp(tmp);
    },
  };
}

/** CLI contracts require `schemaVersion`; API `data` carries it on the envelope. */
function asCliPayload(envelope) {
  return { schemaVersion: envelope.schemaVersion, ...envelope.data };
}

function runHmSubprocess(args, sandbox) {
  return spawnSync(process.execPath, ['--import', sandbox.offlineStubUrl, HM_BIN, ...args], {
    cwd: sandbox.work,
    env: withNoAutoBackup(sandbox.env),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 25_000,
  });
}

async function runHm(args, sandbox, { subprocess = false } = {}) {
  if (subprocess) return runHmSubprocess(args, sandbox);
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = typeof input === 'string' ? input : input?.url || String(input);
    throw new Error('offline fetch stub blocked network call: ' + u);
  };
  try {
    return await runCliInProcess(args, {
      cwd: sandbox.work,
      env: withNoAutoBackup(sandbox.env),
    });
  } finally {
    globalThis.fetch = prevFetch;
  }
}

// ── 1. Package exports & zero side effects on import ─────────────────────────

test('#275: package.json exports "." and "./contracts" and dynamic import produces zero stdout/stderr', () => {
  assert.deepEqual(PKG.exports, {
    '.': { types: './types/api.d.ts', default: './src/api.js' },
    './contracts': { types: './types/json-contracts.d.ts', default: './src/json-contracts.js' },
  });
  assert.deepEqual(PKG.dependencies, {});

  // Import both self-referenced package exports and relative module in a clean Node subprocess
  const probeScript = `
    const mainMod = await import('harness-mgr');
    const contractsMod = await import('harness-mgr/contracts');
    const relMod = await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'api.js')).href)});
    if (mainMod.JSON_SCHEMA_VERSION !== 1 || contractsMod.JSON_SCHEMA_VERSION !== 1) {
      throw new Error('Unexpected schema version');
    }
    if (mainMod.scanStatus !== relMod.scanStatus) {
      throw new Error('harness-mgr export must resolve to src/api.js');
    }
    for (const fn of ${JSON.stringify(EXPECTED_API_FUNCTIONS)}) {
      if (typeof mainMod[fn] !== 'function') {
        throw new Error('Missing export: ' + fn);
      }
    }
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });

  assert.equal(res.status, 0, `Subprocess import failed: ${res.stderr || res.stdout}`);
  assert.equal(res.stdout, '', 'Importing harness-mgr must produce zero stdout output');
  assert.equal(res.stderr, '', 'Importing harness-mgr must produce zero stderr output');
});

// ── 2. Programmatic API functions against isolated sandbox ───────────────────

test('#275: loadConfig and saveConfig work against isolated configDir without touching host config', async () => {
  const sb = createSandbox('hm-api-cfg-');
  try {
    const loaded = await api.loadConfig({ configDir: sb.configDir });
    assert.equal(validateApiEnvelope(loaded).ok, true);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.schemaVersion, JSON_SCHEMA_VERSION);
    assert.equal(loaded.data.config.detectDesktopApps, false);
    assert.equal(path.dirname(loaded.data.path), sb.configDir);

    const saved = await api.saveConfig({ theme: 'nord', density: 'compact' }, { configDir: sb.configDir });
    assert.equal(validateApiEnvelope(saved).ok, true);
    assert.equal(saved.ok, true);
    assert.equal(saved.data.config.theme, 'nord');
    assert.equal(saved.data.config.density, 'compact');
    assert.equal(saved.data.config.detectDesktopApps, false, 'patch save must preserve existing settings');

    const replaced = await api.saveConfig({ theme: 'dracula' }, { configDir: sb.configDir, replace: true });
    assert.equal(replaced.ok, true);
    assert.equal(replaced.data.config.theme, 'dracula');
    assert.equal(replaced.data.config.density, 'comfortable', 'replace: true must reset unspecified keys to defaults');

    const bad = await api.saveConfig(/** @type {any} */ (null), { configDir: sb.configDir });
    assert.equal(validateApiEnvelope(bad).ok, true);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'INVALID_ARGUMENT');
  } finally {
    sb.cleanup();
  }
});

test('#275: listBackups, createBackup, diffBackup, and restoreBackup work end-to-end in isolated sandbox', async () => {
  const sb = createSandbox('hm-api-backup-');
  try {
    const targetFile = path.join(sb.configDir, 'config.json');
    const originalText = fs.readFileSync(targetFile, 'utf8');

    const empty = await api.listBackups({ backupDir: sb.backupDir, configDir: sb.configDir });
    assert.equal(validateApiEnvelope(empty).ok, true);
    assert.equal(empty.ok, true);
    assert.equal(empty.data.snapshots.length, 0);

    const created = await api.createBackup({
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      homeDir: sb.home,
      paths: [targetFile],
      extraAllowedRoots: [sb.configDir],
      note: 'api-test-snapshot',
    });
    assert.equal(validateApiEnvelope(created).ok, true);
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);
    const snapId = created.data.snapshot.id;
    assert.ok(typeof snapId === 'string' && snapId.length > 0);

    const listed = await api.listBackups({ backupDir: sb.backupDir, configDir: sb.configDir });
    assert.equal(listed.ok, true);
    assert.equal(listed.data.snapshots.length, 1);
    assert.equal(listed.data.snapshots[0].id, snapId);

    // Mutate file on disk and diff
    const modifiedText = JSON.stringify({ detectDesktopApps: true, theme: 'dracula' }, null, 2);
    fs.writeFileSync(targetFile, modifiedText, 'utf8');

    const diffed = await api.diffBackup(snapId, { backupDir: sb.backupDir, configDir: sb.configDir, homeDir: sb.home });
    assert.equal(validateApiEnvelope(diffed).ok, true);
    assert.equal(diffed.ok, true, diffed.ok ? '' : diffed.error.message);
    assert.equal(diffed.data.snapshotId, snapId);
    assert.ok(diffed.data.files.some((f) => f.status !== 'identical'));

    // Dry-run restore does not overwrite disk
    const dryRes = await api.restoreBackup(snapId, {
      dryRun: true,
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      homeDir: sb.home,
      extraAllowedRoots: [sb.configDir],
    });
    assert.equal(validateApiEnvelope(dryRes).ok, true);
    assert.equal(dryRes.ok, true, dryRes.ok ? '' : dryRes.error.message);
    assert.equal(dryRes.data.dryRun, true);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), modifiedText);

    // Real restore reverts file and creates a pre-restore safety snapshot
    const restored = await api.restoreBackup(snapId, {
      dryRun: false,
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      homeDir: sb.home,
      extraAllowedRoots: [sb.configDir],
    });
    assert.equal(validateApiEnvelope(restored).ok, true);
    assert.equal(restored.ok, true, restored.ok ? '' : restored.error.message);
    assert.equal(restored.data.dryRun, false);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalText);

    // Invalid backupId error envelopes
    const badDiff = await api.diffBackup('', { backupDir: sb.backupDir });
    assert.equal(badDiff.ok, false);
    assert.equal(badDiff.error.code, 'INVALID_ARGUMENT');

    const missingRestore = await api.restoreBackup('20990101-000000-000-deadbeef', { backupDir: sb.backupDir });
    assert.equal(missingRestore.ok, false);
    assert.ok(missingRestore.error.code);
  } finally {
    sb.cleanup();
  }
});

test('#275: scanStatus, scanEcosystem, runDoctor, listDiscoverCatalog, checkVersions, and listProcesses work in isolation', async () => {
  const sb = createSandbox('hm-api-core-');
  try {
    const status = await api.scanStatus({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      disableHostDiscoveryRoots: true,
      includeDesktop: false,
      includeUtilities: false,
      includeVersions: false,
    });
    assert.equal(validateApiEnvelope(status).ok, true);
    assert.equal(status.ok, true, status.ok ? '' : status.error.message);
    const statusCheck = validateCliJsonPayload('status', {
      schemaVersion: status.schemaVersion,
      ...status.data,
    });
    assert.equal(statusCheck.ok, true, statusCheck.errors.join('; '));

    const eco = await api.scanEcosystem({
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      cacheDir: sb.cacheDir,
      useWorker: false,
    });
    assert.equal(validateApiEnvelope(eco).ok, true);
    assert.equal(eco.ok, true, eco.ok ? '' : eco.error.message);
    assert.ok(eco.data.rules.length >= 1, 'Expected sandbox CLAUDE.md rule');
    assert.ok(eco.data.skills.some((sk) => sk.name === 'demo-skill'), 'Expected sandbox demo-skill');
    assert.equal(validateCliJsonPayload('ecosystem', asCliPayload(eco)).ok, true);

    const projectDoctor = await api.runDoctor({ mode: 'project', cwd: sb.work });
    assert.equal(validateApiEnvelope(projectDoctor).ok, true);
    assert.equal(projectDoctor.ok, true, projectDoctor.ok ? '' : projectDoctor.error.message);
    assert.equal(projectDoctor.data.mode, 'project');
    assert.equal(validateCliJsonPayload('doctor', asCliPayload(projectDoctor)).ok, true);

    const hostDoctor = await api.runDoctor({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      disableHostDiscoveryRoots: true,
      includeDesktop: false,
      skipDiskFootprints: true,
    });
    assert.equal(validateApiEnvelope(hostDoctor).ok, true);
    assert.equal(hostDoctor.ok, true, hostDoctor.ok ? '' : hostDoctor.error.message);
    const hostDocCheck = validateCliJsonPayload('doctor', asCliPayload(hostDoctor));
    assert.equal(hostDocCheck.ok, true, hostDocCheck.errors.join('; '));

    const catalog = await api.listDiscoverCatalog({ kind: 'mcp', limit: 3, useBundledOnly: true });
    assert.equal(validateApiEnvelope(catalog).ok, true);
    assert.equal(catalog.ok, true);
    assert.ok(catalog.data.items.length > 0 && catalog.data.items.length <= 3);
    assert.equal(catalog.data.filter.kind, 'mcp');

    const badCatalog = await api.listDiscoverCatalog({ kind: 'not-a-kind' });
    assert.equal(badCatalog.ok, false);
    assert.equal(badCatalog.error.code, 'INVALID_ARGUMENT');

    const fixtureHarness = {
      id: 'fixture-cli',
      name: 'Fixture CLI',
      installed: true,
      installedVersion: '1.0.0',
      latestSource: { type: 'npm', pkg: '@fixture/cli' },
      githubRepo: null,
    };
    const versions = await api.checkVersions({
      harnesses: [fixtureHarness],
      force: true,
      includeStars: false,
      cacheDir: sb.cacheDir,
      fetchJson: async () => ({ version: '2.0.0' }),
    });
    assert.equal(validateApiEnvelope(versions).ok, true);
    assert.equal(versions.ok, true, versions.ok ? '' : versions.error.message);
    assert.equal(versions.data.harnesses[0].latestVersion, '2.0.0');
    assert.equal(versions.data.summary.outdated, 1);

    const procs = await api.listProcesses({
      platform: 'linux',
      rawProcesses: [],
    });
    assert.equal(validateApiEnvelope(procs).ok, true);
    assert.equal(procs.ok, true, procs.ok ? '' : procs.error.message);
    assert.equal(validateCliJsonPayload('ps', asCliPayload(procs)).ok, true);
  } finally {
    sb.cleanup();
  }
});

// ── 3. AbortSignal & timeoutMs across every API function ─────────────────────

test('#275: pre-aborted AbortSignal returns { ok: false, error: { code: "ABORTED" } } across all API functions', async () => {
  const ac = new AbortController();
  ac.abort('Cancelled before start');
  const opts = { signal: ac.signal };

  const results = await Promise.all([
    api.scanStatus(opts),
    api.scanEcosystem(opts),
    api.runDoctor(opts),
    api.listDiscoverCatalog(opts),
    api.checkVersions(opts),
    api.listProcesses(opts),
    api.listBackups(opts),
    api.createBackup(opts),
    api.diffBackup('20260101-000000-000-abcdef01', opts),
    api.restoreBackup('20260101-000000-000-abcdef01', opts),
    api.loadConfig(opts),
    api.saveConfig({ theme: 'nord' }, opts),
  ]);

  assert.equal(results.length, EXPECTED_API_FUNCTIONS.length);
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    const fnName = EXPECTED_API_FUNCTIONS[i];
    assert.equal(validateApiEnvelope(res).ok, true, `${fnName} must return a valid API envelope`);
    assert.equal(res.ok, false, `${fnName} must fail on pre-aborted signal`);
    assert.equal(res.schemaVersion, JSON_SCHEMA_VERSION);
    assert.equal(res.error.code, 'ABORTED', `${fnName} must return code ABORTED`);
    assert.match(res.error.message, /Cancelled before start/i);
  }
});

test('#275: timeoutMs bounds slow async calls and invalid options return INVALID_OPTIONS', async () => {
  const sb = createSandbox('hm-api-timeout-');
  try {
    const badTimeout = await api.loadConfig({ timeoutMs: -10 });
    assert.equal(badTimeout.ok, false);
    assert.equal(badTimeout.error.code, 'INVALID_OPTIONS');

    const badOpts = await api.loadConfig(/** @type {any} */ ('invalid'));
    assert.equal(badOpts.ok, false);
    assert.equal(badOpts.error.code, 'INVALID_OPTIONS');

    let abortListenerFired = false;
    let fetchSignal = null;
    const timedOut = await api.checkVersions({
      timeoutMs: 40,
      force: true,
      includeStars: false,
      cacheDir: sb.cacheDir,
      harnesses: [
        {
          id: 'slow-cli',
          name: 'Slow CLI',
          installed: true,
          installedVersion: '1.0.0',
          latestSource: { type: 'npm', pkg: '@slow/cli' },
          githubRepo: null,
        },
      ],
      fetchJson: (_url, _timeoutMs, fetchOpts) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ version: '1.0.0' }), 5_000);
          fetchSignal = fetchOpts?.signal ?? null;
          fetchOpts?.signal?.addEventListener(
            'abort',
            () => {
              abortListenerFired = true;
              clearTimeout(timer);
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
            },
            { once: true }
          );
        }),
    });
    assert.equal(validateApiEnvelope(timedOut).ok, true);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error.code, 'TIMEOUT');
    // The custom hook gets the operation signal as its third argument and releases its timer.
    assert.ok(fetchSignal && typeof fetchSignal.addEventListener === 'function', 'fetchJson got no signal');
    assert.equal(abortListenerFired, true);
  } finally {
    sb.cleanup();
  }
});

// ── 4. CLI --json subcommands validated against CLI_JSON_CONTRACTS ───────────

test('#275: every --json CLI subcommand in isolated sandbox validates against validateCliJsonPayload', async () => {
  for (const name of EXPECTED_CLI_JSON_COMMANDS) {
    assert.ok(CLI_JSON_COMMAND_NAMES.includes(name), `CLI_JSON_COMMAND_NAMES missing "${name}"`);
    assert.ok(CLI_JSON_CONTRACTS[name], `CLI_JSON_CONTRACTS missing "${name}"`);
  }

  const sb = createSandbox('hm-cli-json-');
  try {
    const profile = process.platform === 'win32' ? 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1' : '.bashrc';
    const profilePath = path.join(sb.home, profile);
    fs.mkdirSync(path.dirname(profilePath), { recursive: true });
    fs.writeFileSync(profilePath, '# test profile\n');
    const cases = [
      { cmd: 'data', args: ['data', 'status', '--json'], expectSchemaVersion: true },
      { cmd: 'data', args: ['data', 'sync', '--offline', '--force', '--json'], expectSchemaVersion: true },
      { cmd: 'shells', args: ['shells', '--json'], expectSchemaVersion: true },
      { cmd: 'shell', args: ['shell', '--show', profile, '--json'], expectSchemaVersion: true, subprocess: true },
      { cmd: 'shell', args: ['shell', '--diff', '--json'], expectSchemaVersion: true, subprocess: true },
      { cmd: 'statuslines', args: ['statuslines', '--json'], expectSchemaVersion: true },
      { cmd: 'errors', args: ['errors', '--json'], expectSchemaVersion: true },
      { cmd: 'status', args: ['status', '--no-desktop', '--json'], expectSchemaVersion: true, subprocess: true },
      { cmd: 'doctor', args: ['doctor', '--json'], expectSchemaVersion: true },
      { cmd: 'doctor', args: ['doctor', '--project', '--cwd', sb.work, '--json'], expectSchemaVersion: true },
      { cmd: 'doctor', args: ['doctor', '--fix', '--dry-run', '--json'], expectSchemaVersion: true },
      { cmd: 'doctor', args: ['doctor', '--bug-report', '--json'], expectSchemaVersion: true, bugReport: true },
      { cmd: 'discover', args: ['discover', 'mcp', '--limit', '3', '--json'], expectSchemaVersion: false },
      { cmd: 'ecosystem', args: ['ecosystem', '--json'], expectSchemaVersion: true },
      { cmd: 'mcp', args: ['mcp', '--json'], expectSchemaVersion: false },
      { cmd: 'mcp', args: ['mcp', '--grouped', '--json'], expectSchemaVersion: false },
      { cmd: 'skills', args: ['skills', '--json'], expectSchemaVersion: false },
      { cmd: 'lsp', args: ['lsp', '--json'], expectSchemaVersion: false },
      { cmd: 'rules', args: ['rules', '--cwd', sb.work, '--json'], expectSchemaVersion: false },
      { cmd: 'rules', args: ['rules', '--budget', '--cwd', sb.work, '--json'], expectSchemaVersion: true },
      { cmd: 'hooks', args: ['hooks', '--json'], expectSchemaVersion: false },
      { cmd: 'backup', args: ['backup', 'list', '--json'], expectSchemaVersion: true },
      { cmd: 'ps', args: ['ps', '--json'], expectSchemaVersion: true },
      { cmd: 'wsl', args: ['wsl', '--json'], expectSchemaVersion: true },
      { cmd: 'sessions', args: ['sessions', '--json'], expectSchemaVersion: false, subprocess: true },
      { cmd: 'config', args: ['config', '--json'], expectSchemaVersion: true },
      { cmd: 'config', args: ['config', 'theme', 'list', '--json'], expectSchemaVersion: true },
      { cmd: 'setup', args: ['setup', '--json'], expectSchemaVersion: true },
      { cmd: 'setup', args: ['setup', '--apply-recommended', '--dry-run', '--json'], expectSchemaVersion: true },
    ];

    for (const tc of cases) {
      const res = await runHm(tc.args, sb, { subprocess: Boolean(tc.subprocess) });
      assert.equal(
        res.status,
        0,
        `Command "hm ${tc.args.join(' ')}" exited ${res.status}:\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`
      );
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        assert.fail(`Command "hm ${tc.args.join(' ')}" emitted invalid JSON (${err.message}):\n${res.stdout}`);
      }
      if (tc.expectSchemaVersion) {
        assert.equal(
          parsed.schemaVersion,
          JSON_SCHEMA_VERSION,
          `Command "hm ${tc.args.join(' ')}" must stamp schemaVersion=${JSON_SCHEMA_VERSION}`
        );
      }
      const check = validateCliJsonPayload(tc.cmd, parsed);
      assert.equal(
        check.ok,
        true,
        `Contract validation failed for "hm ${tc.args.join(' ')}": ${check.errors.join('; ')}`
      );
      if (['data', 'shell', 'shells', 'statuslines', 'errors'].includes(tc.cmd)) {
        const { schemaVersion, ...unversioned } = parsed;
        for (const invalid of [unversioned, { ...parsed, schemaVersion: schemaVersion + 1 }, { schemaVersion }, []]) {
          assert.equal(validateCliJsonPayload(tc.cmd, invalid).ok, false, tc.args.join(' '));
        }
      }
      if (tc.bugReport) {
        assert.equal(typeof parsed.title, 'string');
        assert.equal(typeof parsed.body, 'string');
        assert.equal(typeof parsed.githubUrl, 'string');
        assert.ok(parsed.diagnostics === null || typeof parsed.diagnostics === 'object');
        const { githubUrl: _dropped, ...noUrl } = parsed;
        assert.equal(validateCliJsonPayload('doctor', noUrl).ok, false, 'bug-report payload needs "githubUrl"');
      }
    }

    // Backup create -> show -> diff -> restore --dry-run JSON contracts
    const createRes = await runHm(['backup', 'create', '--note', 'contract-check', '--json'], sb);
    assert.equal(createRes.status, 0, createRes.stderr || createRes.stdout);
    const createdPayload = JSON.parse(createRes.stdout);
    assert.equal(createdPayload.schemaVersion, JSON_SCHEMA_VERSION);
    assert.equal(validateCliJsonPayload('backup', createdPayload).ok, true);
    const snapId = createdPayload.snapshot.id;

    for (const subArgs of [
      ['backup', 'show', snapId, '--json'],
      ['backup', 'diff', snapId, '--json'],
      ['backup', 'restore', snapId, '--dry-run', '--json'],
    ]) {
      const subRes = await runHm(subArgs, sb);
      assert.equal(subRes.status, 0, `hm ${subArgs.join(' ')} failed: ${subRes.stderr || subRes.stdout}`);
      const subParsed = JSON.parse(subRes.stdout);
      assert.equal(subParsed.schemaVersion, JSON_SCHEMA_VERSION);
      const subCheck = validateCliJsonPayload('backup', subParsed);
      assert.equal(subCheck.ok, true, `hm ${subArgs.join(' ')} invalid: ${subCheck.errors.join('; ')}`);
    }

    // Structured CLI error envelope contract
    const errRes = await runHm(['backup', 'show', '--json'], sb);
    assert.equal(errRes.status, 2);
    const errParsed = JSON.parse(errRes.stdout);
    assert.equal(errParsed.schemaVersion, JSON_SCHEMA_VERSION);
    const errCheck = validateCliJsonPayload('error', errParsed);
    assert.equal(errCheck.ok, true, errCheck.errors.join('; '));
  } finally {
    sb.cleanup();
  }
});

// ── 5. Negative contract validation tests ────────────────────────────────────

test('#275: validateCliJsonPayload rejects malformed payloads, bad schemaVersion, and unknown commands', () => {
  const unknown = validateCliJsonPayload('not-a-command', {});
  assert.equal(unknown.ok, false);

  const badStatus = validateCliJsonPayload('status', []);
  assert.equal(badStatus.ok, false);

  const badSchemaVer = validateCliJsonPayload('status', {
    schemaVersion: 999,
    harnesses: [],
    artifacts: [],
    desktopApps: [],
    utilities: [],
    ecosystemSummary: { mcps: 0, skills: 0, lsps: 0, hooks: 0 },
  });
  assert.equal(badSchemaVer.ok, false);
  assert.ok(badSchemaVer.errors.some((e) => e.includes('schemaVersion')));

  const badError = validateCliJsonPayload('error', { ok: true, error: '' });
  assert.equal(badError.ok, false);

  const badEnvelope = validateApiEnvelope({ ok: true, schemaVersion: 2, data: {} });
  assert.equal(badEnvelope.ok, false);
});

// ── 6. Codex pre-commit review regressions ───────────────────────────────────

test('#275: createBackup maps `paths` to an exact manifest for a file outside default discovery', async () => {
  const sb = createSandbox('hm-api-backup-paths-');
  try {
    const extraDir = path.join(sb.work, 'outside-discovery');
    fs.mkdirSync(extraDir, { recursive: true });
    const extraFile = path.join(extraDir, 'notes.txt');
    fs.writeFileSync(extraFile, 'not a harness config\n', 'utf8');

    const created = await api.createBackup({
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      homeDir: sb.home,
      paths: [extraFile],
      extraAllowedRoots: [sb.work],
    });
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);
    const manifest = created.data.snapshot.entries.map((e) => fs.realpathSync(e.path));
    assert.deepEqual(manifest, [fs.realpathSync(extraFile)]);
  } finally {
    sb.cleanup();
  }
});

test('#275: option validation rejects non-plain objects, partial signals, oversized timeouts, and inherited kinds', async () => {
  const sb = createSandbox('hm-api-validate-');
  try {
    for (const notPlain of [new Map(), new Date(), new Set(), /x/]) {
      const saved = await api.saveConfig(/** @type {any} */ (notPlain), { configDir: sb.configDir, replace: true });
      assert.equal(saved.ok, false);
      assert.equal(saved.error.code, 'INVALID_ARGUMENT');
      const loaded = await api.loadConfig(/** @type {any} */ (notPlain));
      assert.equal(loaded.error.code, 'INVALID_OPTIONS');
    }
    const nullProto = Object.assign(Object.create(null), { configDir: sb.configDir });
    assert.equal((await api.loadConfig(nullProto)).ok, true);

    const partialSignal = { aborted: false, addEventListener() {} };
    const badSignal = await api.loadConfig({ configDir: sb.configDir, signal: /** @type {any} */ (partialSignal) });
    assert.equal(badSignal.error.code, 'INVALID_OPTIONS');

    const hugeTimeout = await api.loadConfig({ configDir: sb.configDir, timeoutMs: 2_147_483_648 });
    assert.equal(hugeTimeout.error.code, 'INVALID_OPTIONS');
    assert.equal((await api.loadConfig({ configDir: sb.configDir, timeoutMs: 2_147_483_647 })).ok, true);

    for (const kind of ['constructor', 'toString', '__proto__']) {
      const res = await api.listDiscoverCatalog({ kind, useBundledOnly: true });
      assert.equal(res.ok, false, `kind "${kind}" must be rejected`);
      assert.equal(res.error.code, 'INVALID_ARGUMENT');
    }
  } finally {
    sb.cleanup();
  }
});

const SLOW_HARNESS = {
  id: 'slow-cli',
  name: 'Slow CLI',
  installed: true,
  installedVersion: '1.0.0',
  latestSource: { type: 'npm', pkg: '@slow/cli' },
  githubRepo: null,
};

test('#275: a synchronous overrun of timeoutMs still returns TIMEOUT', async () => {
  const sb = createSandbox('hm-api-sync-timeout-');
  try {
    const res = await api.checkVersions({
      timeoutMs: 20,
      force: true,
      includeStars: false,
      cacheDir: sb.cacheDir,
      harnesses: [SLOW_HARNESS],
      fetchJson: () => {
        const until = performance.now() + 80;
        while (performance.now() < until) {
          // block the event loop past the deadline
        }
        return { version: '1.0.0' };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'TIMEOUT');
  } finally {
    sb.cleanup();
  }
});

test('#275: the timeout timer keeps a standalone caller alive until TIMEOUT fires', () => {
  const sb = createSandbox('hm-api-standalone-timeout-');
  try {
    const script = `
      const api = await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'api.js')).href)});
      const res = await api.checkVersions({
        timeoutMs: 50,
        force: true,
        includeStars: false,
        cacheDir: ${JSON.stringify(sb.cacheDir)},
        harnesses: [${JSON.stringify(SLOW_HARNESS)}],
        fetchJson: () => new Promise(() => {}),
      });
      console.log(res.error?.code);
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15_000,
    });
    assert.equal(res.status, 0, `Expected exit 0 (13 means the pending await was dropped): ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'TIMEOUT');
  } finally {
    sb.cleanup();
  }
});

test('#275: listDiscoverCatalog reads the registry of the selected configDir and cacheDir', async () => {
  const sb = createSandbox('hm-api-catalog-');
  try {
    const before = fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8');
    const customCache = path.join(sb.tmp, 'custom-cache');
    fs.mkdirSync(customCache, { recursive: true });
    const registry = structuredClone(loadBundledRegistry());
    registry.mcps.push({ ...registry.mcps[0], id: 'mcp-sandbox-only-275', name: 'Sandbox Only MCP 275' });
    writeCachedRemoteRegistry(registry, LOOPBACK_REGISTRY_URL, Math.trunc(Date.now()), customCache);

    const catalog = await api.listDiscoverCatalog({
      kind: 'mcp',
      configDir: sb.configDir,
      cacheDir: customCache,
      includeInstalled: true,
      includeUnsupportedPlatforms: true,
    });
    assert.equal(catalog.ok, true, catalog.ok ? '' : catalog.error.message);
    assert.ok(
      catalog.data.items.some((it) => it.name === 'Sandbox Only MCP 275'),
      'Expected the entry that exists only in the selected registry cache'
    );
    assert.equal(fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8'), before, 'config must stay untouched');
  } finally {
    sb.cleanup();
  }
});

test('#275: runDoctor({ includeLive: true }) runs live probes against the caller directories', async () => {
  const sb = createSandbox('hm-api-live-');
  try {
    const res = await api.runDoctor({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      harnesses: [],
      artifacts: [],
      includeDesktop: false,
      includeLive: true,
      skipDiskFootprints: true,
      timeoutMs: 20_000,
    });
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    assert.equal(res.data.liveProbes.enabled, true);
    const check = validateCliJsonPayload('doctor', asCliPayload(res));
    assert.equal(check.ok, true, check.errors.join('; '));
  } finally {
    sb.cleanup();
  }
});

test('#275: completed `hm wsl --shutdown --yes --json` carries action "shutdown" and validates', async () => {
  const logs = [];
  const origLog = console.log;
  const prevExitCode = process.exitCode;
  let shutdownCalls = 0;
  const deps = {
    isWin: true,
    isInteractive: () => false,
    listRunningWslDistros: async () => ({ ok: true, error: null, names: [] }),
    wsl: {
      listWslDistros: async () => ({ available: true, error: null, distros: [] }),
      scanWslDistro: async () => ({ scanned: true, harnesses: [], lsps: [] }),
      loadWslCache: () => ({}),
      formatRelativeAge: () => '1m ago',
      terminateWslDistro: async () => ({ ok: true }),
      shutdownWsl: async () => {
        shutdownCalls += 1;
        return { ok: true };
      },
    },
  };
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', '--yes', '--json'])), deps);
  } finally {
    console.log = origLog;
    process.exitCode = prevExitCode;
  }
  assert.equal(shutdownCalls, 1);
  const payload = JSON.parse(logs.join('\n'));
  assert.deepEqual(payload, { schemaVersion: JSON_SCHEMA_VERSION, ok: true, action: 'shutdown' });
  const check = validateCliJsonPayload('wsl', payload);
  assert.equal(check.ok, true, check.errors.join('; '));
  const { action: _dropped, ...noAction } = payload;
  assert.equal(validateCliJsonPayload('wsl', { ...noAction, dryRun: false }).ok, false);
});

test('#275: CLI contracts reject a versioned payload that omits schemaVersion', () => {
  const statusBody = {
    harnesses: [],
    artifacts: [],
    desktopApps: [],
    utilities: [],
    ecosystemSummary: { mcps: 0, skills: 0, lsps: 0, hooks: 0 },
  };
  const missing = validateCliJsonPayload('status', statusBody);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.includes('missing required "schemaVersion"')));
  assert.equal(validateCliJsonPayload('status', { schemaVersion: JSON_SCHEMA_VERSION, ...statusBody }).ok, true);

  assert.equal(validateCliJsonPayload('ps', { available: false, wslVm: { running: false, ramBytes: 0 }, totalAiRamBytes: 0, activeProcesses: [] }).ok, false);
  assert.equal(validateCliJsonPayload('config', { path: '/x/config.json', config: {} }).ok, false);
  assert.equal(validateCliJsonPayload('error', { ok: false, error: 'boom' }).ok, false);

  // Config setters promise no schemaVersion, so they stay valid without it.
  assert.equal(validateCliJsonPayload('config', { ok: true, key: 'theme', value: 'nord', path: '/x/config.json' }).ok, true);
});

// ── R2 review regressions ────────────────────────────────────────────────────

test('#275: runDoctor rejects a non-boolean allowWorkspaceMcp', async () => {
  for (const bad of ['false', 'true', 1, null]) {
    const res = await api.runDoctor({ includeLive: true, allowWorkspaceMcp: /** @type {any} */ (bad), harnesses: [], artifacts: [] });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_OPTIONS');
    assert.match(res.error.message, /allowWorkspaceMcp/);
  }
});

test('#275: loadConfig and saveConfig reject homeDir without configDir and write nothing', async () => {
  const sb = createSandbox('hm-api-cfg-home-');
  try {
    const saved = await api.saveConfig({ theme: 'dracula' }, /** @type {any} */ ({ homeDir: sb.home, replace: true }));
    assert.equal(validateApiEnvelope(saved).ok, true);
    assert.equal(saved.ok, false);
    assert.equal(saved.error.code, 'INVALID_OPTIONS');
    assert.match(saved.error.message, /configDir/);

    const loaded = await api.loadConfig(/** @type {any} */ ({ homeDir: sb.home }));
    assert.equal(loaded.ok, false);
    assert.equal(loaded.error.code, 'INVALID_OPTIONS');

    const emptyDir = await api.saveConfig({ theme: 'dracula' }, { configDir: '' });
    assert.equal(emptyDir.ok, false);
    assert.equal(emptyDir.error.code, 'INVALID_OPTIONS');

    // `homeDir` together with `configDir` stays valid and writes only inside the sandbox.
    const ok = await api.saveConfig({ theme: 'nord' }, /** @type {any} */ ({ homeDir: sb.home, configDir: sb.configDir }));
    assert.equal(ok.ok, true, ok.ok ? '' : ok.error.message);
    assert.equal(path.dirname(ok.data.path), sb.configDir);
    assert.deepEqual(fs.readdirSync(sb.home).filter((n) => n === 'config.json'), []);
  } finally {
    sb.cleanup();
  }
});

test(
  '#275: a restore that fails partway keeps restored, failedPath, and preRestoreSnapshotId in error.details',
  { skip: process.platform === 'win32' || process.getuid?.() === 0 },
  async () => {
    const sb = createSandbox('hm-api-partial-');
    const dirB = path.join(sb.work, 'locked');
    try {
      const fileA = path.join(sb.work, 'a.txt');
      const fileB = path.join(dirB, 'b.txt');
      fs.mkdirSync(dirB, { recursive: true });
      fs.writeFileSync(fileA, 'a-original', 'utf8');
      fs.writeFileSync(fileB, 'b-original', 'utf8');
      const common = { backupDir: sb.backupDir, configDir: sb.configDir, homeDir: sb.home, extraAllowedRoots: [sb.work] };

      const created = await api.createBackup({ ...common, paths: [fileA, fileB] });
      assert.equal(created.ok, true, created.ok ? '' : created.error.message);

      fs.writeFileSync(fileA, 'a-changed', 'utf8');
      fs.writeFileSync(fileB, 'b-changed', 'utf8');
      fs.chmodSync(dirB, 0o500);

      const res = await api.restoreBackup(created.data.snapshot.id, common);
      assert.equal(validateApiEnvelope(res).ok, true);
      assert.equal(res.ok, false);
      assert.ok(res.error.details, `expected error.details on ${res.error.code}: ${res.error.message}`);
      assert.ok(Array.isArray(res.error.details.restored));
      assert.equal(typeof res.error.details.preRestoreSnapshotId, 'string');
      // The recovery record names exactly what changed: fileA reverted, fileB failed.
      const restoredPaths = res.error.details.restored.map((/** @type {any} */ r) => (typeof r === 'string' ? r : r.path));
      assert.deepEqual(restoredPaths.map((p) => fs.realpathSync(p)), [fs.realpathSync(fileA)], JSON.stringify(res.error.details));
      fs.chmodSync(dirB, 0o700);
      assert.equal(fs.realpathSync(res.error.details.failedPath), fs.realpathSync(fileB));
      assert.equal(fs.readFileSync(fileA, 'utf8'), 'a-original');
      assert.equal(fs.readFileSync(fileB, 'utf8'), 'b-changed');
    } finally {
      try {
        fs.chmodSync(dirB, 0o700);
      } catch {
        // already removed
      }
      sb.cleanup();
    }
  }
);

test('#275: createBackup rejects a supplied `paths` that is not a non-empty array of non-empty strings', async () => {
  const sb = createSandbox('hm-api-paths-');
  try {
    for (const bad of ['a.txt', null, [], [''], ['ok', 3], {}]) {
      const res = await api.createBackup({
        backupDir: sb.backupDir,
        configDir: sb.configDir,
        homeDir: sb.home,
        paths: /** @type {any} */ (bad),
      });
      assert.equal(res.ok, false, `paths=${JSON.stringify(bad)}`);
      assert.equal(res.error.code, 'INVALID_OPTIONS');
    }
    const listed = await api.listBackups({ backupDir: sb.backupDir, configDir: sb.configDir });
    assert.equal(listed.ok, true);
    assert.equal(listed.data.snapshots.length, 0, 'a rejected `paths` must not fall back to default discovery');
  } finally {
    sb.cleanup();
  }
});

test('#275: listProcesses keeps an explicit empty list empty and reads configDir when the list is omitted', async () => {
  const sb = createSandbox('hm-api-ps-');
  try {
    fs.writeFileSync(
      path.join(sb.configDir, 'config.json'),
      JSON.stringify({
        detectDesktopApps: false,
        customHarnesses: [{ id: 'fixture-ps-275', name: 'Fixture PS', commands: ['fixture-ps-275'] }],
      }),
      'utf8'
    );
    const rawProcesses = [{ pid: 4242, name: 'fixture-ps-275', lower: 'fixture-ps-275', ramBytes: 1024 }];
    const base = { platform: 'linux', rawProcesses, configDir: sb.configDir };

    const omitted = await api.listProcesses(base);
    assert.equal(omitted.ok, true, omitted.ok ? '' : omitted.error.message);
    assert.equal(omitted.data.activeProcesses.length, 1, 'custom harness of the selected configDir must match');

    const empty = await api.listProcesses({ ...base, harnesses: [], desktopApps: [] });
    assert.equal(empty.ok, true);
    assert.equal(empty.data.activeProcesses.length, 0, 'explicit empty lists must match nothing');

    const bad = await api.listProcesses({ ...base, harnesses: /** @type {any} */ ('claude') });
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'INVALID_OPTIONS');
  } finally {
    sb.cleanup();
  }
});

test('#275: checkVersions summary accounts for every installed harness', async () => {
  const sb = createSandbox('hm-api-summary-');
  try {
    const npm = (pkg) => ({ type: 'npm', pkg });
    const res = await api.checkVersions({
      harnesses: /** @type {any} */ ([
        { id: 'f-old', installed: true, installedVersion: '1.0.0', latestSource: npm('@f/old') },
        { id: 'f-same', installed: true, installedVersion: '2.0.0', latestSource: npm('@f/same') },
        { id: 'f-ahead', installed: true, installedVersion: '3.0.0', latestSource: npm('@f/ahead') },
        { id: 'f-managed', installed: true, installedVersion: '1.0.0', latestSource: { type: 'none' } },
        { id: 'f-pinned', installed: true, installedVersion: '1.0.0', pinnedVersion: '1.0.0', latestSource: npm('@f/pin') },
        { id: 'f-repair', installed: true, installedVersion: '1.0.0', health: 'needs-repair', latestSource: npm('@f/rep') },
        { id: 'f-absent', installed: false, latestSource: npm('@f/absent') },
      ]),
      force: true,
      cacheDir: sb.cacheDir,
      fetchJson: async () => ({ version: '2.0.0' }),
    });
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    const s = res.data.summary;
    assert.equal(s.total, 7);
    assert.equal(s.installed, 6);
    assert.deepEqual(
      { outdated: s.outdated, upToDate: s.upToDate, ahead: s.ahead, managed: s.managed, pinned: s.pinned, needsRepair: s.needsRepair },
      { outdated: 1, upToDate: 1, ahead: 1, managed: 1, pinned: 1, needsRepair: 1 }
    );
    assert.equal(s.outdated + s.upToDate + s.ahead + s.managed + s.pinned + s.needsRepair + s.unknown, s.installed);
  } finally {
    sb.cleanup();
  }
});

test('#275: backup contracts require hasErrors (diff), skipped (restore), and scanErrors (list)', () => {
  const base = { schemaVersion: JSON_SCHEMA_VERSION, ok: true };
  const cases = [
    [{ ...base, snapshotId: 'x', files: [] }, /hasErrors/],
    [{ ...base, snapshotId: 'x', files: [], hasErrors: 'no' }, /hasErrors/],
    [{ ...base, dryRun: true, snapshotId: 'x', restored: [] }, /skipped/],
    [{ ...base, storeDir: '/s', snapshots: [], totalBlobBytes: 0, blobCount: 0 }, /scanErrors/],
  ];
  for (const [payload, pattern] of cases) {
    const check = validateCliJsonPayload('backup', payload);
    assert.equal(check.ok, false, JSON.stringify(payload));
    assert.match(check.errors.join('; '), pattern);
  }
  for (const payload of [
    { ...base, snapshotId: 'x', files: [], hasErrors: false },
    { ...base, dryRun: true, snapshotId: 'x', restored: [], skipped: [] },
    { ...base, storeDir: '/s', snapshots: [], totalBlobBytes: 0, blobCount: 0, scanErrors: [] },
  ]) {
    const check = validateCliJsonPayload('backup', payload);
    assert.equal(check.ok, true, check.errors.join('; '));
  }
});

test('#275: runDoctor reads disk footprints under the selected homeDir and stays cancellable', async () => {
  const { buildDataDirMap } = await import('../../src/sessions.js');
  const sb = createSandbox('hm-api-doc-home-');
  try {
    const map = buildDataDirMap({ homeDir: sb.home, localAppDataDir: sb.localappdata });
    for (const spec of Object.values(map)) {
      for (const dir of [...spec.dataDirs, ...spec.cacheDirs]) {
        assert.ok(
          dir.startsWith(sb.home) || dir.startsWith(sb.localappdata),
          `footprint dir escapes the selected home: ${dir}`
        );
      }
    }

    const opts = {
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      harnesses: /** @type {any} */ ([{ id: 'claude', name: 'Claude Code', installed: true, commands: ['claude'] }]),
      artifacts: [],
      includeDesktop: true,
    };
    const res = await api.runDoctor({ ...opts, timeoutMs: 30_000 });
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    const check = validateCliJsonPayload('doctor', asCliPayload(res));
    assert.equal(check.ok, true, check.errors.join('; '));

    const ac = new AbortController();
    const pending = api.runDoctor({ ...opts, signal: ac.signal });
    setImmediate(() => ac.abort('stop'));
    const aborted = await pending;
    assert.equal(aborted.ok, false);
    assert.equal(aborted.error.code, 'ABORTED');
  } finally {
    sb.cleanup();
  }
});

test('#275: scanStatus and scanEcosystem use the registry of the selected configDir and cacheDir', async () => {
  const sb = createSandbox('hm-api-reg-');
  try {
    const registry = loadBundledRegistry();
    const marker = {
      ...registry.lsps?.[0],
      id: 'fixture-lsp-275',
      name: 'fixture-lsp-275',
      language: 'fixture',
      checkCmd: 'node',
      npmPkg: null,
    };
    writeCachedRemoteRegistry({ ...registry, lsps: [...(registry.lsps || []), marker] }, LOOPBACK_REGISTRY_URL, Date.now(), sb.cacheDir);
    const eco = await api.scanEcosystem({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: path.dirname(process.execPath),
    });
    assert.equal(eco.ok, true, eco.ok ? '' : eco.error.message);
    assert.ok(
      eco.data.lsps.some((l) => l.name === 'fixture-lsp-275'),
      'LSP scan must read the registry cached in the selected cacheDir'
    );
  } finally {
    sb.cleanup();
  }
});

// ── 7. Codex R3 review regressions ───────────────────────────────────────────

/** An option value whose numeric read (inside retention pruning) runs `onRead` once `ready()` holds. */
function abortDuringPrune(ready, onRead) {
  let fired = false;
  return {
    fired: () => fired,
    value: {
      valueOf() {
        if (!fired && ready()) {
          fired = true;
          onRead();
        }
        return 50;
      },
    },
  };
}

test('#275 R3: a cancel that arrives after the final write returns the committed backup and restore', async () => {
  const sb = createSandbox('hm-api-latecancel-');
  try {
    const targetFile = path.join(sb.configDir, 'config.json');
    const originalText = fs.readFileSync(targetFile, 'utf8');
    const base = {
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      homeDir: sb.home,
      extraAllowedRoots: [sb.configDir],
    };
    const snapshotsDir = path.join(sb.backupDir, 'snapshots');
    const manifestCount = () =>
      fs.existsSync(snapshotsDir) ? fs.readdirSync(snapshotsDir).filter((f) => f.endsWith('.json')).length : 0;

    // createBackup: abort while retention pruning runs, after the manifest is published.
    const createCtl = new AbortController();
    const createHook = abortDuringPrune(() => manifestCount() === 1, () => createCtl.abort());
    const created = await api.createBackup({
      ...base,
      paths: [targetFile],
      signal: createCtl.signal,
      maxSnapshots: /** @type {any} */ (createHook.value),
    });
    assert.equal(createHook.fired(), true, 'abort did not fire during retention pruning');
    assert.equal(createCtl.signal.aborted, true);
    assert.equal(created.ok, true, created.ok ? '' : `${created.error.code}: ${created.error.message}`);
    assert.equal(validateApiEnvelope(created).ok, true);
    const snapId = created.data.snapshot.id;
    assert.ok(fs.existsSync(path.join(snapshotsDir, `${snapId}.json`)));

    // restoreBackup: abort while retention pruning runs, after the target is overwritten.
    fs.writeFileSync(targetFile, '{"changed":true}\n', 'utf8');
    const restoreCtl = new AbortController();
    const restoreHook = abortDuringPrune(
      () => fs.readFileSync(targetFile, 'utf8') === originalText,
      () => restoreCtl.abort()
    );
    const restored = await api.restoreBackup(snapId, {
      ...base,
      signal: restoreCtl.signal,
      maxSnapshots: /** @type {any} */ (restoreHook.value),
    });
    assert.equal(restoreHook.fired(), true, 'abort did not fire during retention pruning');
    assert.equal(restored.ok, true, restored.ok ? '' : `${restored.error.code}: ${restored.error.message}`);
    assert.equal(restored.data.restored.length, 1);
    assert.equal(restored.data.restored[0].path, targetFile);
    assert.ok(restored.data.preRestoreSnapshotId);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), originalText);

    // A timeout that fires in the same window also keeps the committed result.
    // Give slow CI filesystems (Windows Defender / NTFS) headroom to reach the final write before the deadline.
    fs.writeFileSync(targetFile, '{"changed":2}\n', 'utf8');
    const timeoutMs = 3000;
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    let timedStart = 0;
    const slowHook = abortDuringPrune(
      () => fs.readFileSync(targetFile, 'utf8') === originalText,
      () => {
        // Hold the event loop past the deadline, after the final write, without spinning CPU.
        while (true) {
          const remaining = Math.ceil(timeoutMs + 200 - (performance.now() - timedStart));
          if (remaining <= 0) break;
          Atomics.wait(waitBuf, 0, 0, remaining);
        }
      }
    );
    timedStart = performance.now();
    const timedRestore = await api.restoreBackup(snapId, {
      ...base,
      timeoutMs,
      maxSnapshots: /** @type {any} */ (slowHook.value),
    });
    assert.equal(slowHook.fired(), true, 'timeout hook did not fire during retention pruning');
    assert.ok(performance.now() - timedStart >= timeoutMs, 'the restore did not cross its deadline');
    assert.equal(timedRestore.ok, true, timedRestore.ok ? '' : `${timedRestore.error.code}: ${timedRestore.error.message}`);

    // A cancel before any write still reports ABORTED and changes nothing.
    fs.writeFileSync(targetFile, '{"changed":3}\n', 'utf8');
    const early = new AbortController();
    const pending = api.restoreBackup(snapId, { ...base, signal: early.signal });
    early.abort();
    const earlyRes = await pending;
    assert.equal(earlyRes.ok, false);
    assert.equal(earlyRes.error.code, 'ABORTED');
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"changed":3}\n');
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: createBackup rejects homeDir without configDir or paths and writes nothing', async () => {
  const sb = createSandbox('hm-api-backup-home-');
  try {
    const res = await api.createBackup({ homeDir: sb.home, backupDir: sb.backupDir });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_OPTIONS');
    assert.match(res.error.message, /configDir/);
    assert.deepEqual(fs.readdirSync(sb.backupDir), []);

    // With `configDir`, discovery stays inside the selected directories.
    const scoped = await api.createBackup({ homeDir: sb.home, backupDir: sb.backupDir, configDir: sb.configDir });
    assert.equal(scoped.ok, true, scoped.ok ? '' : scoped.error.message);
    for (const file of scoped.data.snapshot.files || []) {
      assert.ok(
        file.path.startsWith(sb.home) || file.path.startsWith(sb.configDir),
        `backup target escapes the selection: ${file.path}`
      );
    }
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: live Doctor probes ignore ambient credential directories outside homeDir', async () => {
  const sb = createSandbox('hm-api-live-env-');
  const ambient = path.join(sb.tmp, 'ambient-creds');
  const saved = { CODEX_HOME: process.env.CODEX_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
  try {
    const jwt = ['e30', Buffer.from(JSON.stringify({ exp: 1 })).toString('base64url'), 'sig'].join('.');
    fs.mkdirSync(path.join(ambient, 'opencode'), { recursive: true });
    fs.writeFileSync(
      path.join(ambient, 'auth.json'),
      JSON.stringify({ tokens: { id_token: jwt, access_token: jwt, refresh_token: 'r' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(ambient, 'opencode', 'auth.json'),
      JSON.stringify({ anthropic: { type: 'oauth', access: jwt, refresh: 'r', expires: 1 } }),
      'utf8'
    );
    process.env.CODEX_HOME = ambient;
    process.env.XDG_DATA_HOME = ambient;

    const res = await api.runDoctor({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      harnesses: /** @type {any} */ (
        ['codex', 'opencode'].map((id) => ({ id, name: id, installed: true, installedVersion: '1.0.0', commands: [id] }))
      ),
      artifacts: [],
      includeDesktop: false,
      includeLive: true,
      skipDiskFootprints: true,
      timeoutMs: 20_000,
    });
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    const auth = res.data.liveProbes.auth;
    for (const id of ['codex', 'opencode']) {
      const row = auth.find((a) => a.harnessId === id);
      assert.ok(row, `no auth row for ${id}`);
      assert.equal(row.authPath, null, `${id} read an auth file outside homeDir`);
      assert.equal(row.tokenStatus, 'missing');
    }
    assert.ok(!JSON.stringify(res.data).includes('ambient-creds'));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    sb.cleanup();
  }
});

test('#275 R3: scanStatus and runDoctor discover harnesses on the selected pathEnv', async () => {
  const sb = createSandbox('hm-api-pathenv-');
  try {
    const binDir = path.join(sb.tmp, 'fake-bin');
    fs.mkdirSync(binDir, { recursive: true });
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo 9.9.9\r\n', 'utf8');
    } else {
      fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\necho 9.9.9\n', { mode: 0o755 });
    }
    const base = {
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      disableHostDiscoveryRoots: true,
      includeDesktop: false,
    };
    const scanOpts = { ...base, includeUtilities: false, includeEcosystem: false, includeVersions: false };
    const codexOf = (res) => res.data.harnesses.find((h) => h.id === 'codex');

    const found = await api.scanStatus({ ...scanOpts, pathEnv: [binDir, path.join(sb.tmp, 'missing')].join(path.delimiter) });
    assert.equal(found.ok, true, found.ok ? '' : found.error.message);
    assert.equal(codexOf(found).installed, true);
    assert.ok(JSON.stringify(codexOf(found)).includes('fake-bin'));

    const none = await api.scanStatus({ ...scanOpts, pathEnv: '' });
    assert.equal(none.ok, true);
    assert.equal(codexOf(none).installed, false);

    // An explicit `pathDirs` still wins over `pathEnv`.
    const explicit = await api.scanStatus({ ...scanOpts, pathEnv: binDir, pathDirs: [] });
    assert.equal(codexOf(explicit).installed, false);

    const doctorOpts = { ...base, skipDiskFootprints: true, ecosystem: /** @type {any} */ ({ mcpServers: [], skills: [], lsps: [], hooks: [] }) };
    const withBin = await api.runDoctor({ ...doctorOpts, pathEnv: binDir });
    const withoutBin = await api.runDoctor({ ...doctorOpts, pathEnv: '' });
    assert.equal(withBin.ok, true, withBin.ok ? '' : withBin.error.message);
    assert.equal(withoutBin.ok, true, withoutBin.ok ? '' : withoutBin.error.message);
    const codexItems = (res) => res.data.items.filter((it) => it.harnessId === 'codex').length;
    assert.ok(codexItems(withBin) > 0, 'Doctor did not discover codex on the selected pathEnv');
    assert.equal(codexItems(withoutBin), 0);
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: scanStatus snapshots share no nested data with the built-in catalog', async () => {
  const sb = createSandbox('hm-api-clone-');
  try {
    const opts = {
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      cwd: sb.work,
      pathEnv: '',
      disableHostDiscoveryRoots: true,
      includeDesktop: false,
      includeUtilities: false,
      includeEcosystem: false,
      includeVersions: false,
    };
    const first = await api.scanStatus(opts);
    assert.equal(first.ok, true, first.ok ? '' : first.error.message);
    const victim = first.data.harnesses.find((h) => Array.isArray(h.commands) && h.commands.length > 0);
    assert.ok(victim, 'no harness with commands');
    const catalogBefore = JSON.stringify(getEffectiveCatalog());
    victim.commands.push('mutated-by-caller');
    victim.commands[0] = 'mutated-by-caller';
    assert.equal(JSON.stringify(getEffectiveCatalog()), catalogBefore);

    const second = await api.scanStatus(opts);
    assert.ok(!JSON.stringify(second.data).includes('mutated-by-caller'));
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: runDoctor copies caller harnesses before the footprint scan writes to them', async () => {
  const sb = createSandbox('hm-api-frozen-');
  try {
    const harness = Object.freeze({ id: 'claude', name: 'Claude Code', installed: true, commands: Object.freeze(['claude']) });
    const res = await api.runDoctor({
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      harnesses: /** @type {any} */ (Object.freeze([harness])),
      artifacts: [],
      includeDesktop: false,
    });
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    assert.deepEqual(Object.keys(harness), ['id', 'name', 'installed', 'commands']);
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: listDiscoverCatalog applies includeInstalled to every kind before the limit', async () => {
  const bundled = loadBundledRegistry();
  const mcp = (bundled.mcps || []).find((m) => Array.isArray(m.mcpNames) && m.mcpNames.length > 0);
  assert.ok(mcp, 'bundled registry has no MCP with mcpNames');
  const base = {
    registry: bundled,
    harnesses: [],
    ecosystem: /** @type {any} */ ({ mcpServers: [{ name: mcp.mcpNames[0] }], skills: [], lsps: [], hooks: [] }),
    includeUnsupportedPlatforms: true,
  };
  const hasMcp = (res) => res.data.items.some((it) => it.discoverKind === 'mcp' && it.id === mcp.id);

  const withInstalled = await api.listDiscoverCatalog({ ...base, kind: 'mcp', includeInstalled: true });
  assert.equal(withInstalled.ok, true, withInstalled.ok ? '' : withInstalled.error.message);
  assert.equal(hasMcp(withInstalled), true);

  for (const includeInstalled of [false, undefined]) {
    for (const kind of ['mcp', 'all', 'skill', 'utility', 'lsp']) {
      const res = await api.listDiscoverCatalog({ ...base, kind, includeInstalled });
      assert.equal(res.ok, true, res.ok ? '' : res.error.message);
      assert.equal(hasMcp(res), false);
      assert.deepEqual(res.data.items.filter((it) => it.alreadyInstalled).map((it) => it.key), []);
    }
  }

  // The installed entry is dropped before the per-category limit, so the limit still fills.
  const limited = await api.listDiscoverCatalog({ ...base, kind: 'mcp', includeInstalled: false, limit: 1 });
  assert.equal(limited.data.items.length, 1);
  assert.equal(limited.data.items[0].alreadyInstalled, false);
});

test('#275 R3: skipCacheWrite: true keeps the registry lookup from re-keying the legacy cache', async () => {
  const LEGACY_URL = 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/catalog/registry.json';
  const sb = createSandbox('hm-api-regcache-');
  try {
    const cacheDir = path.join(sb.tmp, 'legacy-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    writeCachedRemoteRegistry(loadBundledRegistry(), LEGACY_URL, Date.now(), cacheDir);
    const listing = () => fs.readdirSync(cacheDir, { recursive: true }).map(String).sort();
    const before = listing();
    assert.ok(before.length > 0);

    const opts = {
      config: /** @type {any} */ ({}),
      cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      useWorker: false,
    };
    for (const skipCacheWrite of [true, undefined]) {
      const eco = await api.scanEcosystem({ ...opts, skipCacheWrite });
      assert.equal(eco.ok, true, eco.ok ? '' : eco.error.message);
      assert.deepEqual(listing(), before);
    }
    const discover = await api.listDiscoverCatalog({ config: /** @type {any} */ ({}), cacheDir, kind: 'mcp' });
    assert.equal(discover.ok, true);
    assert.deepEqual(listing(), before);
  } finally {
    sb.cleanup();
  }
});

test('#275 R3: `hm wsl --shutdown|--stop --yes --json` on a non-Windows host fails with the action shape', async () => {
  for (const [argv, expected] of [
    [['wsl', '--shutdown', '--yes', '--json'], { action: 'shutdown' }],
    [['wsl', '--stop', 'Ubuntu', '--yes', '--json'], { action: 'stop', distro: 'Ubuntu' }],
  ]) {
    const logs = [];
    const origLog = console.log;
    const prevExitCode = process.exitCode;
    let exitCode;
    console.log = (...args) => logs.push(args.join(' '));
    try {
      process.exitCode = 0;
      await cmdWsl(createCliContext(parseCliArgs(/** @type {string[]} */ (argv))), { isWin: false, isInteractive: () => false });
      exitCode = process.exitCode;
    } finally {
      console.log = origLog;
      process.exitCode = prevExitCode;
    }
    const payload = JSON.parse(logs.join('\n'));
    assert.equal(exitCode, 1);
    assert.equal(payload.schemaVersion, JSON_SCHEMA_VERSION);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.error, 'string');
    assert.ok(payload.error.length > 0);
    assert.equal(payload.distros, undefined);
    assert.deepEqual({ action: payload.action, ...(payload.distro ? { distro: payload.distro } : {}) }, expected);
    const check = validateCliJsonPayload('wsl', payload);
    assert.equal(check.ok, true, check.errors.join('; '));
  }
});

test('#275 R3: skills-diff and sessions contracts reject a payload that omits a documented field', () => {
  const side = { scope: 'user', path: '/tmp/a/SKILL.md' };
  const skillsDiff = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok: true,
    skill: 'demo-skill',
    duplicateStatus: 'override',
    identical: false,
    differsOnlyInRedacted: false,
    truncated: false,
    stats: { added: 1, removed: 0, modified: 0, unchanged: 3 },
    left: side,
    right: { ...side, scope: 'project' },
    unifiedDiff: '+line',
    pairs: [],
  };
  assert.equal(validateCliJsonPayload('skills', skillsDiff).ok, true);
  for (const key of Object.keys(skillsDiff)) {
    const { [key]: _omitted, ...rest } = skillsDiff;
    const check = validateCliJsonPayload('skills', rest);
    assert.equal(check.ok, false, `skills(diff) accepted a payload without "${key}"`);
    assert.ok(check.errors.some((e) => e.includes(`"${key}"`) || e.includes(key)), check.errors.join('; '));
  }

  const session = {
    harnessId: 'claude',
    harnessName: 'Claude Code',
    title: 'demo',
    mtimeMs: 1_700_000_000_000,
    resumeLabel: 'claude --resume abc',
  };
  assert.equal(validateCliJsonPayload('sessions', [session]).ok, true);
  for (const key of Object.keys(session)) {
    const { [key]: _omitted, ...rest } = session;
    assert.equal(validateCliJsonPayload('sessions', [rest]).ok, false, `sessions accepted an item without "${key}"`);
  }
  assert.equal(validateCliJsonPayload('sessions', [{ ...session, mtimeMs: '1' }]).ok, false);
});

// ---------------------------------------------------------------------------------------------
// R4 review regressions
// ---------------------------------------------------------------------------------------------

/** @param {number} ms */
function busyWait(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // block the event loop
  }
}

test('#275 R4: createBackup with homeDir always needs backupDir or configDir, also with paths', async () => {
  const sb = createSandbox('hm-api-r4-backup-');
  try {
    const target = path.join(sb.home, 'r4-target.txt');
    fs.writeFileSync(target, 'r4', 'utf8');

    const res = await api.createBackup({ homeDir: sb.home, paths: [target] });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_OPTIONS');
    assert.match(res.error.message, /backupDir/);
    assert.deepEqual(fs.readdirSync(sb.backupDir), []);

    const blank = await api.createBackup({ homeDir: sb.home, paths: [target], backupDir: '  ', configDir: '' });
    assert.equal(blank.ok, false);
    assert.equal(blank.error.code, 'INVALID_OPTIONS');

    const scoped = await api.createBackup({ homeDir: sb.home, paths: [target], backupDir: sb.backupDir });
    assert.equal(scoped.ok, true, scoped.ok ? '' : scoped.error.message);
    assert.equal(scoped.data.storeDir, path.resolve(sb.backupDir));
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: runDoctor inside an application Worker posts nothing to the application parentPort', async () => {
  const { Worker } = await import('node:worker_threads');
  const sb = createSandbox('hm-api-r4-worker-');
  try {
    const entry = path.join(sb.work, 'app-worker.mjs');
    fs.writeFileSync(
      entry,
      `
      import { parentPort, workerData } from 'node:worker_threads';
      const api = await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'api.js')).href)});
      // A direct import of the worker module must stay silent too.
      await import(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src', 'doctor-worker.js')).href)});
      const res = await api.runDoctor(workerData.doctorOpts);
      parentPort.postMessage({ tag: 'app-done', ok: res.ok, error: res.ok ? null : res.error.message });
      `,
      'utf8'
    );
    const doctorOpts = {
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      homeDir: sb.home,
      appDataDir: sb.appdata,
      localAppDataDir: sb.localappdata,
      cwd: sb.work,
      pathEnv: '',
      disableHostDiscoveryRoots: true,
      includeDesktop: false,
      skipDiskFootprints: true,
    };
    /** @type {any[]} */
    const messages = [];
    const worker = new Worker(pathToFileURL(entry), { workerData: { app: 'third-party', doctorOpts } });
    worker.on('message', (m) => messages.push(m));
    const exitCode = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('exit', resolve);
    });
    assert.equal(exitCode, 0);
    assert.deepEqual(messages, [{ tag: 'app-done', ok: true, error: null }]);
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: a committed saveConfig never returns TIMEOUT or ABORTED', async () => {
  const sb = createSandbox('hm-api-r4-save-');
  const cfgFile = path.join(sb.configDir, 'config.json');
  try {
    // Warm the module cache so the calls below reach the write without an async module load.
    const warm = await api.saveConfig({ theme: 'nord' }, { configDir: sb.configDir });
    assert.equal(warm.ok, true, warm.ok ? '' : warm.error.message);

    // Warm the pre-save backup path (#644) too (the first save skips backup when config.json
    // does not exist yet), and scale the deadline budget from the measured warm-backup latency
    // so loaded Windows hostile-env runners do not time out before saveConfigSafe starts.
    const backupWarmStartedAt = performance.now();
    const warmBackup = await api.saveConfig({ theme: 'nord' }, { configDir: sb.configDir });
    const warmBackupMs = performance.now() - backupWarmStartedAt;
    assert.equal(warmBackup.ok, true, warmBackup.ok ? '' : warmBackup.error.message);

    // The write overruns the deadline: the save is on disk, so the result is ok.
    const minBudgetMs = process.platform === 'win32' ? 3000 : 1000;
    const timeoutMs = Math.min(15_000, Math.max(minBudgetMs, Math.ceil(warmBackupMs * 4)));
    let slowReads = 0;
    let overrunStartedAt = 0;
    const slowPatch = {
      get theme() {
        if (slowReads++ === 0) {
          const remaining = overrunStartedAt + timeoutMs + 50 - performance.now();
          if (remaining > 0) busyWait(Math.ceil(remaining));
        }
        return 'dracula';
      },
    };
    overrunStartedAt = performance.now();
    const overrun = await api.saveConfig(slowPatch, { configDir: sb.configDir, timeoutMs });
    assert.equal(overrun.ok, true, overrun.ok ? '' : `${overrun.error.code}: ${overrun.error.message}`);
    assert.ok(slowReads >= 1, 'expected saveConfigSafe to read slowPatch.theme');
    assert.ok(performance.now() - overrunStartedAt >= timeoutMs, 'expected write to overrun timeoutMs');
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).theme, 'dracula');

    // The caller aborts while the write runs: the save is on disk, so the result is ok.
    const ctrl = new AbortController();
    const abortingPatch = {
      get theme() {
        ctrl.abort(new Error('caller stop'));
        return 'gruvbox';
      },
    };
    const lateAbort = await api.saveConfig(abortingPatch, { configDir: sb.configDir, signal: ctrl.signal });
    assert.equal(lateAbort.ok, true, lateAbort.ok ? '' : `${lateAbort.error.code}: ${lateAbort.error.message}`);
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).theme, 'gruvbox');

  } finally {
    sb.cleanup();
  }
});

test('#275 R4: checkVersions returns deep copies that share nothing with the built-in catalog', async () => {
  const sb = createSandbox('hm-api-r4-vclone-');
  try {
    const opts = {
      configDir: sb.configDir,
      cacheDir: sb.cacheDir,
      disableHostDiscoveryRoots: true,
      includeStars: false,
      skipCacheWrite: true,
      fetchJson: async () => null,
    };
    const first = await api.checkVersions(opts);
    assert.equal(first.ok, true, first.ok ? '' : first.error.message);
    const victim = first.data.harnesses.find((h) => Array.isArray(h.commands) && h.commands.length > 0);
    assert.ok(victim, 'no harness with commands');
    const catalogBefore = JSON.stringify(getEffectiveCatalog());
    victim.commands.push('mutated-by-caller');
    victim.commands[0] = 'mutated-by-caller';
    assert.equal(JSON.stringify(getEffectiveCatalog()), catalogBefore);

    const second = await api.checkVersions(opts);
    assert.ok(!JSON.stringify(second.data).includes('mutated-by-caller'));

    // Caller-supplied records are copied too, nested data included.
    const mine = { ...SLOW_HARNESS, commands: ['slow'] };
    const third = await api.checkVersions({ ...opts, harnesses: [mine] });
    assert.equal(third.ok, true);
    assert.notEqual(third.data.harnesses[0].commands, mine.commands);
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: the first fetchJson failure in checkVersions aborts the sibling requests', async () => {
  const sb = createSandbox('hm-api-r4-fetchfail-');
  try {
    /** @type {(v: string) => void} */
    let siblingSettled = () => {};
    const sibling = new Promise((resolve) => {
      siblingSettled = resolve;
    });
    const started = performance.now();
    const res = await api.checkVersions({
      cacheDir: sb.cacheDir,
      force: true,
      includeStars: false,
      skipCacheWrite: true,
      harnesses: [
        { ...SLOW_HARNESS, id: 'fail-cli', latestSource: { type: 'npm', pkg: '@fail/cli' } },
        { ...SLOW_HARNESS },
      ],
      /** @param {string} url @param {number} _timeoutMs @param {{ signal: AbortSignal }} ctx */
      fetchJson: async (url, _timeoutMs, ctx) => {
        if (url.includes('fail')) {
          await new Promise((r) => setTimeout(r, 5));
          throw new Error('registry exploded');
        }
        return new Promise((resolve) => {
          const giveUp = setTimeout(() => {
            siblingSettled('never-aborted');
            resolve(null);
          }, 3000);
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(giveUp);
            siblingSettled('aborted');
            resolve(null);
          });
        });
      },
    });
    assert.equal(res.ok, false);
    assert.match(res.error.message, /registry exploded/);
    assert.equal(await sibling, 'aborted');
    assert.ok(performance.now() - started < 2000, 'sibling request was not stopped promptly');
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: checkVersions({ skipCacheWrite: true }) never writes version-cache.json', async (t) => {
  const profile = isolateWindowsCoordProfile(t);
  const sb = createSandbox('hm-api-r4-vcache-');
  const cacheFile = path.join(sb.cacheDir, 'version-cache.json');
  try {
    // The sandbox seeds a cache file: the read-only call must leave its bytes alone.
    const seeded = fs.readFileSync(cacheFile, 'utf8');
    const opts = {
      cacheDir: sb.cacheDir,
      force: true,
      includeStars: false,
      harnesses: [{ ...SLOW_HARNESS }],
      fetchJson: async () => ({ version: '2.0.0' }),
    };
    const readOnly = await api.checkVersions({ ...opts, skipCacheWrite: true });
    assert.equal(readOnly.ok, true, readOnly.ok ? '' : readOnly.error.message);
    assert.equal(readOnly.data.harnesses[0].latestVersion, '2.0.0');
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), seeded, 'skipCacheWrite: true wrote version-cache.json');
    assert.deepEqual(fs.readdirSync(sb.cacheDir).filter((f) => f.includes('version-cache')), ['version-cache.json']);

    const writing = await api.checkVersions(opts);
    assert.equal(writing.ok, true);
    if (process.platform === 'win32') {
      assert.equal(path.dirname(getCacheWipeLockPath(sb.cacheDir)), path.join(profile, CACHE_COORD_DIR_NAME));
    }
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(saved['npm:@slow/cli']?.version, '2.0.0', 'default checkVersions keeps its cache write');
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: a caller abort is never replaced by a later TIMEOUT', async (t) => {
  const sb = createSandbox('hm-api-r4-firstcancel-');
  try {
    const target = path.join(sb.home, 'r4-cancel.txt');
    fs.writeFileSync(target, 'r4', 'utf8');
    const ctrl = new AbortController();
    let noteReads = 0;
    // Mutating operation: the caller aborts first, then the timeout deadline passes while the
    // operation waits for the runner to settle.
    const res = await api.createBackup({
      paths: [target],
      backupDir: sb.backupDir,
      configDir: sb.configDir,
      signal: ctrl.signal,
      timeoutMs: 20,
      get note() {
        if (noteReads++ === 0) {
          ctrl.abort(new Error('caller stop'));
          busyWait(60);
        }
        return 'r4';
      },
    });
    assert.equal(res.ok, false, 'a backup aborted before the engine starts must not succeed');
    assert.equal(res.error.code, 'ABORTED', `${res.error.code}: ${res.error.message}`);
    assert.match(res.error.message, /caller stop/);

    // Module loading can exhaust a real deadline before the caller's timer runs.
    // Advance both the timer queue and the API's monotonic clock inside the request.
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const ctrl2 = new AbortController();
    const scan = await api.checkVersions({
      cacheDir: sb.cacheDir,
      force: true,
      includeStars: false,
      skipCacheWrite: true,
      harnesses: [{ ...SLOW_HARNESS }],
      signal: ctrl2.signal,
      config: {},
      offline: false, // Always exercise the injected fetch, even on offline hosts.
      timeoutMs: 60,
      fetchJson: () => {
        ctrl2.abort(new Error('caller stop'));
        elapsed = 61;
        t.mock.timers.tick(elapsed);
        return new Promise(() => {});
      },
    });
    assert.equal(elapsed, 61, 'the request must cross the deadline after caller abort');
    assert.equal(scan.ok, false);
    assert.equal(scan.error.code, 'ABORTED');
    assert.match(scan.error.message, /caller stop/);
  } finally {
    sb.cleanup();
  }
});

test('#275 R4: runDoctor rejects an explicit empty cwd in both modes', async () => {
  for (const mode of ['project', 'host']) {
    for (const cwd of ['', '   ', 42]) {
      const res = await api.runDoctor(/** @type {any} */ ({ mode, cwd }));
      assert.equal(res.ok, false, `${mode} cwd ${JSON.stringify(cwd)} was accepted`);
      assert.equal(res.error.code, 'INVALID_OPTIONS');
      assert.match(res.error.message, /cwd/);
    }
  }
});

test('#275 R5: backup functions reject blank directory overrides and an unscoped homeDir', async () => {
  const sb = createSandbox('hm-api-r5-scope-');
  try {
    const target = path.join(sb.home, 'r5-target.txt');
    fs.writeFileSync(target, 'r5', 'utf8');
    const calls = {
      listBackups: (/** @type {any} */ o) => api.listBackups(o),
      createBackup: (/** @type {any} */ o) => api.createBackup({ paths: [target], ...o }),
      diffBackup: (/** @type {any} */ o) => api.diffBackup('any-id', o),
      restoreBackup: (/** @type {any} */ o) => api.restoreBackup('any-id', o),
    };
    for (const [name, call] of Object.entries(calls)) {
      for (const key of ['backupDir', 'configDir', 'homeDir']) {
        for (const blank of ['', '   ', 7]) {
          const res = await call({ backupDir: sb.backupDir, configDir: sb.configDir, [key]: blank });
          assert.equal(res.ok, false, `${name} accepted ${key}=${JSON.stringify(blank)}`);
          assert.equal(res.error.code, 'INVALID_OPTIONS', `${name} ${key}: ${res.error.message}`);
          assert.match(res.error.message, new RegExp(key));
        }
      }
      const unscoped = await call({ homeDir: sb.home });
      assert.equal(unscoped.ok, false, `${name} accepted homeDir without a store`);
      assert.equal(unscoped.error.code, 'INVALID_OPTIONS');
    }
    // A restore may write under the config root: `backupDir` alone leaves the host root allowed.
    const restore = await api.restoreBackup('any-id', { homeDir: sb.home, backupDir: sb.backupDir });
    assert.equal(restore.ok, false);
    assert.equal(restore.error.code, 'INVALID_OPTIONS');
    assert.match(restore.error.message, /configDir/);
    assert.deepEqual(fs.readdirSync(sb.backupDir), []);
  } finally {
    sb.cleanup();
  }
});

test('#275 R5: a read-only runner that blocks past the deadline and throws returns TIMEOUT', async () => {
  const sb = createSandbox('hm-api-r5-throw-');
  try {
    const res = await api.checkVersions({
      timeoutMs: 20,
      force: true,
      includeStars: false,
      skipCacheWrite: true,
      cacheDir: sb.cacheDir,
      harnesses: [{ ...SLOW_HARNESS }],
      fetchJson: () => {
        busyWait(80);
        throw new Error('late failure');
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'TIMEOUT');
  } finally {
    sb.cleanup();
  }
});

test('#275 R5: contracts need the Doctor variant, Discover platforms, and purge symlink fields', () => {
  const project = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: 'project',
    cwd: '/repo',
    gitRoot: '/repo',
    ok: true,
    exitCode: 0,
    failOn: 'error',
    summary: {},
    items: [],
    budget: {},
    gitignore: {},
  };
  assert.equal(validateCliJsonPayload('doctor', project).ok, true);
  assert.equal(validateCliJsonPayload('doctor', { ...project, gitRoot: null }).ok, true);
  for (const key of ['failOn', 'gitRoot']) {
    const { [key]: _omitted, ...rest } = /** @type {Record<string, any>} */ (project);
    assert.equal(validateCliJsonPayload('doctor', rest).ok, false, `doctor(project) accepted a payload without "${key}"`);
  }

  const fix = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok: true,
    dryRun: true,
    safeOnly: false,
    kindFilter: null,
    summary: {},
    applied: [],
    skipped: [],
    failed: [],
  };
  assert.equal(validateCliJsonPayload('doctor', fix).ok, true);
  const { kindFilter: _kindFilter, ...noKind } = fix;
  assert.equal(validateCliJsonPayload('doctor', noKind).ok, false);

  const item = { id: 'x', name: 'X', discoverKind: 'mcp', worksWith: [], platforms: null };
  assert.equal(validateCliJsonPayload('discover', [item]).ok, true);
  assert.equal(validateCliJsonPayload('discover', [{ ...item, platforms: ['darwin'] }]).ok, true);
  const { platforms: _platforms, ...noPlatforms } = item;
  assert.equal(validateCliJsonPayload('discover', [noPlatforms]).ok, false);

  const purge = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok: true,
    removed: [],
    missing: [],
    unlinkedSymlinks: [],
    errors: [],
  };
  assert.equal(validateCliJsonPayload('config', purge).ok, true);
  const { unlinkedSymlinks: _links, ...noLinks } = purge;
  assert.equal(validateCliJsonPayload('config', noLinks).ok, false);
});

test('#275 R4: contracts need every documented LSP, Discover --update, and bug-report field', () => {
  const lsp = {
    name: 'typescript-language-server',
    language: 'typescript',
    command: 'typescript-language-server',
    inPath: true,
    broken: false,
    status: 'ok',
  };
  assert.equal(validateCliJsonPayload('lsp', [lsp]).ok, true);
  for (const key of Object.keys(lsp)) {
    const { [key]: _omitted, ...rest } = /** @type {Record<string, any>} */ (lsp);
    assert.equal(validateCliJsonPayload('lsp', [rest]).ok, false, `lsp accepted an item without "${key}"`);
  }
  assert.equal(validateCliJsonPayload('lsp', [{ ...lsp, inPath: 'yes' }]).ok, false);

  const update = { schemaVersion: JSON_SCHEMA_VERSION, ok: true, cached: false, status: {}, diff: {} };
  assert.equal(validateCliJsonPayload('discover', update).ok, true);
  assert.equal(validateCliJsonPayload('discover', { ...update, diff: null }).ok, true);
  for (const key of Object.keys(update)) {
    const { [key]: _omitted, ...rest } = /** @type {Record<string, any>} */ (update);
    assert.equal(validateCliJsonPayload('discover', rest).ok, false, `discover(update) accepted a payload without "${key}"`);
  }

  const draft = {
    schemaVersion: JSON_SCHEMA_VERSION,
    title: 't',
    body: 'b',
    githubUrl: 'https://github.com/example/repo/issues/new',
    issueUrl: 'https://github.com/example/repo/issues/new',
    bodyTruncated: false,
    urlTruncated: false,
    contextKind: 'cli',
    includeDiagnostics: false,
    bugReportEnabled: true,
    diagnostics: null,
  };
  assert.equal(validateCliJsonPayload('doctor', draft).ok, true);
  for (const key of Object.keys(draft).filter((k) => k !== 'title' && k !== 'body')) {
    const { [key]: _omitted, ...rest } = /** @type {Record<string, any>} */ (draft);
    assert.equal(validateCliJsonPayload('doctor', rest).ok, false, `doctor(bug-report) accepted a payload without "${key}"`);
  }
});

test('#275 R6: hidden options, blank cacheDir, and sparse paths are rejected before any work', async () => {
  const sb = createSandbox('hm-api-r6-opts-');
  try {
    const target = path.join(sb.home, 'r6-target.txt');
    fs.writeFileSync(target, 'r6', 'utf8');
    const scope = { backupDir: sb.backupDir, configDir: sb.configDir };

    // A non-enumerable `dryRun: true` must not turn into a real restore.
    const created = await api.createBackup({ ...scope, paths: [target], extraAllowedRoots: [sb.home] });
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);
    fs.writeFileSync(target, 'r6-changed', 'utf8');
    const hidden = Object.defineProperty({ ...scope, extraAllowedRoots: [sb.home] }, 'dryRun', { value: true, enumerable: false });
    const res = await api.restoreBackup(created.data.snapshot.id, hidden);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_OPTIONS');
    assert.match(res.error.message, /dryRun/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'r6-changed');

    const hiddenDir = Object.defineProperty({}, 'backupDir', { value: sb.backupDir, enumerable: false });
    const listed = await api.listBackups(hiddenDir);
    assert.equal(listed.ok, false);
    assert.equal(listed.error.code, 'INVALID_OPTIONS');

    const seeded = fs.readFileSync(path.join(sb.cacheDir, 'version-cache.json'), 'utf8');
    for (const cacheDir of ['', '   ']) {
      let fetched = 0;
      const versions = await api.checkVersions({
        cacheDir,
        force: true,
        includeStars: false,
        harnesses: [{ ...SLOW_HARNESS }],
        fetchJson: async () => {
          fetched++;
          return { version: '9.9.9' };
        },
      });
      assert.equal(versions.ok, false);
      assert.equal(versions.error.code, 'INVALID_OPTIONS');
      assert.equal(fetched, 0);
    }
    assert.equal(fs.readFileSync(path.join(sb.cacheDir, 'version-cache.json'), 'utf8'), seeded);

    const before = fs.readdirSync(sb.backupDir).sort();
    const sparse = await api.createBackup({ ...scope, paths: /** @type {any} */ (Array(1)) });
    assert.equal(sparse.ok, false);
    assert.equal(sparse.error.code, 'INVALID_OPTIONS');
    assert.deepEqual(fs.readdirSync(sb.backupDir).sort(), before);
  } finally {
    sb.cleanup();
  }
});

test('#275 R6: listDiscoverCatalog without harnesses includes the built-in harness catalog', async () => {
  const base = { kind: 'cli', useBundledOnly: true, includeInstalled: true, includeUnsupportedPlatforms: true };
  const res = await api.listDiscoverCatalog(base);
  assert.equal(res.ok, true, res.ok ? '' : res.error.message);
  const ids = new Set(res.data.items.map((it) => it.id));
  const builtIn = getEffectiveCatalog().filter((h) => res.data.items.some((it) => it.id === h.id));
  assert.ok(builtIn.length >= 5, `only ${builtIn.length} built-in harnesses in ${[...ids].join(', ')}`);

  // An explicit empty list stays empty of built-in harnesses.
  const empty = await api.listDiscoverCatalog({ ...base, harnesses: [] });
  assert.equal(empty.ok, true);
  assert.ok(empty.data.items.length < res.data.items.length);

  // The returned items share nothing with the catalog.
  const catalogBefore = JSON.stringify(getEffectiveCatalog());
  for (const it of res.data.items) {
    for (const v of Object.values(it)) if (Array.isArray(v)) v.push('mutated-by-caller');
  }
  assert.equal(JSON.stringify(getEffectiveCatalog()), catalogBefore);
});

test('#275 R6: a cancelled restore dry run reports the cancel, not a committed result', async () => {
  const sb = createSandbox('hm-api-r6-dry-');
  try {
    const target = path.join(sb.home, 'r6-dry.txt');
    fs.writeFileSync(target, 'r6', 'utf8');
    const scope = { backupDir: sb.backupDir, configDir: sb.configDir, extraAllowedRoots: [sb.home] };
    const created = await api.createBackup({ ...scope, paths: [target] });
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);

    const ctrl = new AbortController();
    const pending = api.restoreBackup(created.data.snapshot.id, { ...scope, dryRun: true, signal: ctrl.signal });
    ctrl.abort(new Error('caller stop'));
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'ABORTED');
  } finally {
    sb.cleanup();
  }
});

test('#275 R7: options are read once, before the first async boundary', async () => {
  const sb = createSandbox('hm-api-r7-snap-');
  try {
    const target = path.join(sb.home, 'r7-target.txt');
    fs.writeFileSync(target, 'r7', 'utf8');
    const scope = { backupDir: sb.backupDir, configDir: sb.configDir, extraAllowedRoots: [sb.home] };
    const created = await api.createBackup({ ...scope, paths: [target] });
    assert.equal(created.ok, true, created.ok ? '' : created.error.message);
    fs.writeFileSync(target, 'r7-changed', 'utf8');

    // The caller flips `dryRun` and the allow-list right after the call: the preview stays a preview.
    const opts = { ...scope, extraAllowedRoots: [sb.home], dryRun: true };
    const pending = api.restoreBackup(created.data.snapshot.id, opts);
    opts.dryRun = false;
    opts.extraAllowedRoots.length = 0;
    const res = await pending;
    assert.equal(res.ok, true, res.ok ? '' : res.error.message);
    assert.equal(res.data.dryRun, true);
    assert.equal(fs.readFileSync(target, 'utf8'), 'r7-changed');

    // An accessor that throws gives an error envelope, not a rejected promise.
    const throwing = {
      get backupDir() {
        throw new Error('accessor exploded');
      },
    };
    const listed = await api.listBackups(throwing);
    assert.equal(validateApiEnvelope(listed).ok, true);
    assert.equal(listed.ok, false);
    assert.equal(listed.error.code, 'INVALID_OPTIONS');
    assert.match(listed.error.message, /accessor exploded/);
  } finally {
    sb.cleanup();
  }
});

test('#275 R7: an error envelope that also carries data is invalid', () => {
  const err = { ok: false, schemaVersion: JSON_SCHEMA_VERSION, error: { code: 'X', message: 'x' } };
  assert.equal(validateApiEnvelope(err).ok, true);
  assert.equal(validateApiEnvelope({ ...err, data: {} }).ok, false);
});

test('#275 R8: a __proto__ option key never supplies inherited settings', async () => {
  const sb = createSandbox('hm-api-r8-proto-');
  try {
    const target = path.join(sb.home, 'r8-target.txt');
    fs.writeFileSync(target, 'r8', 'utf8');

    // Top level: rejected outright.
    const top = JSON.parse(JSON.stringify({ homeDir: sb.home, paths: [target] }));
    Object.defineProperty(top, '__proto__', { value: { configDir: sb.configDir }, enumerable: true, writable: true, configurable: true });
    const res = await api.createBackup(top);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_OPTIONS');
    assert.match(res.error.message, /__proto__/);
    assert.deepEqual(fs.readdirSync(sb.backupDir), []);

    // Nested: the copy keeps it as an own data property and keeps a plain prototype.
    const nested = JSON.parse('{"__proto__": {"installed": true}, "id": "x", "name": "X"}');
    const versions = await api.checkVersions({
      cacheDir: sb.cacheDir,
      includeStars: false,
      skipCacheWrite: true,
      harnesses: [nested],
      fetchJson: async () => null,
    });
    assert.equal(versions.ok, true, versions.ok ? '' : versions.error.message);
    assert.equal(versions.data.summary.installed, 0);
    assert.equal(Object.getPrototypeOf(versions.data.harnesses[0]), Object.prototype);
  } finally {
    sb.cleanup();
  }
});

test('#275 R8: option processing counts against timeoutMs', async () => {
  const res = await api.listBackups({
    timeoutMs: 20,
    get backupDir() {
      busyWait(70);
      return os.tmpdir();
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'TIMEOUT');
});
