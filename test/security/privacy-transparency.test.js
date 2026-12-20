import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { getAppVersion, getMinimalUserAgent } from '../../src/app-version.js';
import {
  OFFLINE_ERROR_CODE,
  fetchWithNetPolicy,
  isOfflineMode,
  isOfflineError,
  setCliOfflineMode,
  setConfigOfflineMode,
  createConfigOfflinePolicy,
  getOfflineOverrideReason,
  setCliTraceNet,
  isTraceNetEnabled,
  setNetworkTraceWriter,
  setConfigUseGithubToken,
  isGithubAuthEnabled,
  getGithubAuthOverrideReason,
} from '../../src/net.js';
import {
  getGithubApiAuthHeaders,
  fetchJson,
  checkLatestVersions,
  fetchReleaseNotes,
  resolveGithubLatestReleaseRedirect,
  recordInstalledVersionCache,
  readVersionCache,
} from '../../src/versions.js';
import { checkSelfUpdate, runSelfUpdate } from '../../src/self-update.js';
import { refreshRemoteRegistry, clearInMemoryRegistryCache, getRegistryCacheFilePath } from '../../src/registry.js';
import {
  probeHttpMcpServer,
  probeStdioMcpServer,
  probeMcpServersLive,
  probeTier1AuthHealth,
  runDoctorLiveProbes,
} from '../../src/live-probes.js';
import {
  getCacheWipeLockPath,
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  withCacheWipeLock,
  writeCacheWipeMarker,
} from '../../src/fs-safe.js';
import { saveInventoryCache } from '../../src/inventory-cache.js';
import { checkVersions, runDoctor } from '../../src/api.js';
import { callRemote, watchRemoteEvents } from '../../src/remote/client.js';
import {
  updateHostHarness,
  installDiscoverHarness,
  updateWslHarness,
  repairHostHarness,
  fixHarnessArch,
  removeInstallAction,
  runNativeDoctor,
} from '../../src/updater.js';
import { checkUtilityLatestVersions } from '../../src/utilities.js';
import {
  buildBugReportDraft,
  rebuildBugReportDraftWithEnvironmentId,
  rebuildBugReportDraftWithDescription,
  checkGhCliAvailabilityAsync,
  submitBugReportViaGh,
  openBugReportInBrowser,
} from '../../src/tui/bug-report.js';
import { DEFAULT_CONFIG, normalizeConfig, CONFIG_KEY_REGISTRY, getConfigSubactions } from '../../src/config.js';
import { clearLocalCachesAndActivityLog } from '../../src/local-data.js';
import { appendActivity, readActivityLog } from '../../src/activity-log.js';
import { GLOBAL_FLAGS, FLAG_DESCRIPTIONS, parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import {
  createSettingsModalState,
  getSettingsRows,
  buildSettingsModal,
  handleSettingsModalKey,
} from '../../src/tui/settings.js';
import { renderBugReportModal } from '../../src/tui/modals.js';
import { summarizeManualRefreshNotice } from '../../src/tui/state.js';
import { buildWslProbeScript } from '../../src/wsl.js';
import { handleBugReportModalKeypress } from '../../src/tui/keypress/bug-report-modal.js';
import { getDedupeActiveCopyUnsafeReason } from '../../src/cli/doctor.js';
import { stripAnsi } from '../../src/ansi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const trackedTempDirs = new Set();

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  trackedTempDirs.add(dir);
  return dir;
}

afterEach(() => {
  for (const dir of Array.from(trackedTempDirs)) {
    trackedTempDirs.delete(dir);
    try {
      fs.chmodSync(dir, 0o700);
    } catch {}
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

async function withIsolatedProcessDirs(baseDir, fn) {
  const keys = ['HM_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'APPDATA'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const cfgDir = path.join(baseDir, 'cfg');
  const cacheDir = path.join(baseDir, 'cache');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  process.env.HM_CONFIG_DIR = cfgDir;
  process.env.XDG_CONFIG_HOME = cfgDir;
  process.env.XDG_CACHE_HOME = cacheDir;
  process.env.LOCALAPPDATA = cacheDir;
  process.env.APPDATA = cfgDir;
  try {
    return await fn({ cfgDir, cacheDir });
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function buildIsolatedCliEnv(extraEnv = {}) {
  const isoRoot = extraEnv.HM_CONFIG_DIR || makeTempDir('hm-490-iso-');
  const cleanEnv = { ...process.env };
  delete cleanEnv.HM_OFFLINE;
  delete cleanEnv.HM_DEBUG_NET;
  delete cleanEnv.HM_NO_GITHUB_AUTH;
  delete cleanEnv.HM_DEBUG;
  delete cleanEnv.DEBUG;
  cleanEnv.XDG_CONFIG_HOME = path.join(isoRoot, '.xdg-config');
  cleanEnv.XDG_CACHE_HOME = path.join(isoRoot, '.xdg-cache');
  cleanEnv.LOCALAPPDATA = path.join(isoRoot, '.localappdata');
  cleanEnv.APPDATA = path.join(isoRoot, '.appdata');
  Object.assign(cleanEnv, extraEnv);
  return cleanEnv;
}

function runHmCli(args, extraEnv = {}) {
  const cleanEnv = buildIsolatedCliEnv(extraEnv);
  try {
    const stdout = execFileSync(process.execPath, [BIN_PATH, ...args], {
      env: cleanEnv,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 20_000,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function runHmCliCaptureBoth(args, extraEnv = {}) {
  const cleanEnv = buildIsolatedCliEnv(extraEnv);
  const res = spawnSync(process.execPath, [BIN_PATH, ...args], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 25_000,
    shell: false,
  });
  return {
    status: res.status ?? 1,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

afterEach(() => {
  setCliOfflineMode(null);
  setConfigOfflineMode(false);
  setCliTraceNet(false);
  setNetworkTraceWriter(null);
  setConfigUseGithubToken(true);
});

describe('#490: --offline / HM_OFFLINE=1 / offlineMode hard kill-switch', () => {
  it('enforces offline precedence: explicit opt > --offline > HM_OFFLINE > config.offlineMode > false', () => {
    assert.equal(isOfflineMode({ env: {} }), false);

    setConfigOfflineMode(true);
    assert.equal(isOfflineMode({ env: {} }), true);
    assert.equal(isOfflineMode({ env: { HM_OFFLINE: '0' } }), false);
    assert.equal(isOfflineMode({ env: { HM_OFFLINE: 'false' } }), false);
    assert.deepEqual(getOfflineOverrideReason({ env: { HM_OFFLINE: '0' } }), {
      locked: true,
      enabled: false,
      source: 'HM_OFFLINE',
    });

    setCliOfflineMode(true);
    assert.equal(isOfflineMode({ env: { HM_OFFLINE: '0' } }), true);
    assert.deepEqual(getOfflineOverrideReason({ env: { HM_OFFLINE: '0' } }), {
      locked: true,
      enabled: true,
      source: '--offline',
    });

    assert.equal(isOfflineMode({ env: { HM_OFFLINE: '1' }, offline: false }), false);
  });

  it('guarantees zero outbound sockets in fetchWithNetPolicy when offline (real HTTP server + mock fetchFn)', async () => {
    let serverHits = 0;
    const server = http.createServer((_req, res) => {
      serverHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"version":"9.9.9"}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const url = `http://127.0.0.1:${port}/test`;

    try {
      // 1. CLI --offline
      setCliOfflineMode(true);
      await assert.rejects(
        () => fetchWithNetPolicy(url, {}, { env: {} }),
        (err) => isOfflineError(err) && err.code === OFFLINE_ERROR_CODE
      );

      // 2. HM_OFFLINE=1
      setCliOfflineMode(null);
      await assert.rejects(
        () => fetchWithNetPolicy(url, {}, { env: { HM_OFFLINE: '1' } }),
        (err) => isOfflineError(err)
      );

      // 3. config.offlineMode
      setConfigOfflineMode(true);
      let fetchFnCalled = false;
      await assert.rejects(
        () =>
          fetchWithNetPolicy(
            url,
            {},
            {
              env: {},
              fetchFn: async () => {
                fetchFnCalled = true;
                return new Response('{}');
              },
            }
          ),
        (err) => isOfflineError(err)
      );
      assert.equal(fetchFnCalled, false, 'fetchFn must not be called in offline mode');
      assert.equal(serverHits, 0, 'zero sockets may reach the HTTP server in offline mode');
    } finally {
      server.close();
    }
  });

  it('short-circuits checkLatestVersions, fetchReleaseNotes, refreshRemoteRegistry, checkSelfUpdate, and probeHttpMcpServer cleanly when offline', async () => {
    const tmpDir = makeTempDir('hm-490-offline-');
    try {
      let fetchCalls = 0;
      const countingFetch = async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      };

      const env = { HM_OFFLINE: '1' };

      // 1. checkLatestVersions
      const harnesses = [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          installedVersion: '1.0.0',
          latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
          githubRepo: 'anthropics/claude-code',
        },
      ];
      await checkLatestVersions(harnesses, { force: true, cacheDir: tmpDir, env, fetchFn: countingFetch });
      assert.equal(harnesses[0].latestCheckStatus, 'offline');
      assert.equal(harnesses[0].latestCheckFailed, false);
      assert.match(String(harnesses[0].latestCheckError || ''), /offline/i);

      // 2. fetchReleaseNotes
      const notes = await fetchReleaseNotes(harnesses[0], { force: true, cacheDir: tmpDir, env, fetchFn: countingFetch });
      assert.equal(notes.offline, true);
      assert.match(notes.body, /offline/i);

      // 3. refreshRemoteRegistry (with isolated process config/cache env so loadConfig never touches host dirs)
      const regRes = await withIsolatedProcessDirs(tmpDir, () =>
        refreshRemoteRegistry({ force: true, cacheDir: tmpDir, env, fetchFn: countingFetch })
      );
      assert.equal(regRes.ok, false);
      assert.equal(regRes.offline, true);
      assert.match(String(regRes.error || ''), /offline/i);

      // 4. checkSelfUpdate
      const suRes = await checkSelfUpdate({
        force: true,
        cacheFile: path.join(tmpDir, 'self-update.json'),
        env,
        fetchFn: countingFetch,
      });
      assert.equal(suRes.offline, true);
      assert.match(String(suRes.error || ''), /offline/i);

      // 5. probeHttpMcpServer & probeMcpServersLive (counted as skipped, never failed/mcp-live-error)
      const probeRes = await probeHttpMcpServer(
        { name: 'remote-mcp', transport: 'http', url: 'https://example.com/mcp', harnessId: 'claude' },
        { env, fetchFn: countingFetch }
      );
      assert.equal(probeRes.status, 'skipped');
      assert.equal(probeRes.offline, true);
      assert.equal(probeRes.skippedReason, 'offline-mode');
      assert.match(String(probeRes.note || ''), /offline/i);

      const liveRes = await probeMcpServersLive({
        servers: [{ name: 'remote-mcp', transport: 'http', url: 'https://example.com/mcp', harnessId: 'claude' }],
        env,
        fetchFn: countingFetch,
      });
      assert.equal(liveRes.summary.probed, 0);
      assert.equal(liveRes.summary.failed, 0);
      assert.equal(liveRes.summary.skipped, 1);
      assert.equal(liveRes.items.some((it) => it.kind === 'mcp-live-error'), false);

      assert.equal(fetchCalls, 0, 'zero outbound fetches should occur across all callers in offline mode');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('CLI --offline and HM_OFFLINE=1 short-circuit self-update and registry update cleanly (including --apply --force)', () => {
    const tmpDir = makeTempDir('hm-490-cli-offline-');
    try {
      const su = runHmCliCaptureBoth(['self-update', '--check', '--offline', '--json'], { HM_CONFIG_DIR: tmpDir });
      const suJson = JSON.parse(su.stdout);
      assert.match(String(suJson.error || ''), /offline/i);

      const suApply = runHmCliCaptureBoth(['update', '--apply', '--force', '--offline', '--json'], { HM_CONFIG_DIR: tmpDir });
      assert.equal(suApply.status, 1);
      const suApplyJson = JSON.parse(suApply.stdout);
      assert.equal(suApplyJson.error?.code || suApplyJson.code, 'OFFLINE_MODE');
      assert.equal(suApplyJson.error, 'Cannot run `hm update` while offline mode is active.');

      const reg = runHmCliCaptureBoth(['registry', 'update', '--json'], {
        HM_CONFIG_DIR: tmpDir,
        HM_OFFLINE: '1',
      });
      const regJson = JSON.parse(reg.stdout);
      assert.equal(regJson.ok, false);
      assert.match(String(regJson.error || ''), /offline/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runSelfUpdate blocks network subprocesses when offline, and remote HTTP clients enforce offline mode', async () => {
    let subCalls = 0;
    const suRes = await runSelfUpdate(() => {}, {
      env: { HM_OFFLINE: '1' },
      runCommand: async () => { subCalls += 1; return { ok: true, code: 0 }; },
      execCapture: async () => { subCalls += 1; return { ok: true, stdout: '', stderr: '' }; },
    });
    assert.equal(suRes.ok, false);
    assert.equal(suRes.offline, true);
    assert.equal(subCalls, 0, 'no update subprocess may run when offline');

    const lines = [];
    setNetworkTraceWriter((line) => lines.push(line));
    setCliTraceNet(true);
    await assert.rejects(
      () =>
        callRemote(
          { transport: 'http', url: 'https://127.0.0.1:45999', token: 'remote-secret-token' },
          'info',
          {},
          { env: { HM_OFFLINE: '1' } }
        ),
      (err) => isOfflineError(err)
    );
    await assert.rejects(
      () =>
        watchRemoteEvents(
          { transport: 'http', url: 'https://127.0.0.1:45999', token: 'remote-secret-token' },
          () => {},
          { env: { HM_OFFLINE: '1' } }
        ),
      (err) => isOfflineError(err)
    );
    assert.equal(lines.length, 2);
    assert.equal(lines.some((l) => l.includes('remote-secret-token')), false);
    assert.equal(lines.some((l) => l.includes('/api/v1/')), false, 'non-public endpoints must log origin only');

    // Outbound bug-report auth probes and submission subprocesses (gh & browser) are also blocked offline
    let spawnCalls = 0;
    const countingSpawn = () => {
      spawnCalls += 1;
      throw new Error('must not spawn when offline');
    };
    const ghCheckOffline = await checkGhCliAvailabilityAsync({
      env: { HM_OFFLINE: '1' },
      ghCmd: 'gh',
      spawn: countingSpawn,
    });
    assert.equal(ghCheckOffline.available, false);
    assert.equal(ghCheckOffline.authenticated, false);
    assert.equal(ghCheckOffline.offline, true);
    const ghOffline = await submitBugReportViaGh(
      { title: 'Bug', body: 'Body' },
      { env: { HM_OFFLINE: '1' }, spawn: countingSpawn }
    );
    assert.equal(ghOffline.ok, false);
    assert.equal(ghOffline.offline, true);
    const browserOffline = await openBugReportInBrowser(
      { title: 'Bug', body: 'Body', githubUrl: 'https://github.com/littledog-inds/harness-mgr/issues/new' },
      { env: { HM_OFFLINE: '1' }, spawn: countingSpawn }
    );
    assert.equal(browserOffline.ok, false);
    assert.equal(browserOffline.offline, true);

    // Shared package-manager install/update/repair/arch runners refuse to spawn when offline (both CLI and TUI paths)
    // Use non-existent fixture command/distro names so a guard regression could never touch real package managers or WSL.
    const safeFixtureCmd = '__hm_test_never_run_cmd__';
    const updRes = await updateHostHarness(
      { name: 'TestTool', updateAction: { cmd: safeFixtureCmd, args: ['--fixture'] } },
      () => {},
      { env: { HM_OFFLINE: '1' } }
    );
    assert.equal(updRes.ok, false);
    assert.equal(updRes.offline, true);
    const instRes = await installDiscoverHarness(
      { name: 'TestTool', defaultInstall: { cmd: safeFixtureCmd, args: ['--fixture'] } },
      () => {},
      { env: { HM_OFFLINE: '1' } }
    );
    assert.equal(instRes.ok, false);
    assert.equal(instRes.offline, true);
    const wslRes = await updateWslHarness(
      { name: 'TestTool', distro: '__hm_test_never_run_distro__', updateLabel: `${safeFixtureCmd} --fixture` },
      () => {},
      { env: { HM_OFFLINE: '1' } }
    );
    assert.equal(wslRes.ok, false);
    assert.equal(wslRes.offline, true);
    const repRes = await repairHostHarness(
      { name: 'TestTool', repairAction: { cmd: safeFixtureCmd, args: ['--fixture'] } },
      () => {},
      { env: { HM_OFFLINE: '1' } }
    );
    assert.equal(repRes.ok, false);
    assert.equal(repRes.offline, true);
    const archRes = await fixHarnessArch(
      { name: 'TestTool', hostArch: 'arm64', fixArchAction: { cmd: safeFixtureCmd, args: ['--fixture'] } },
      () => {},
      { env: { HM_OFFLINE: '1' } }
    );
    assert.equal(archRes.ok, false);
    assert.equal(archRes.offline, true);

    // Direct stdio MCP probe also skips offline without spawning
    const stdioOffline = await probeStdioMcpServer(
      { name: 'npx-mcp', harnessId: 'claude-code', command: 'npx', args: ['-y', 'example-mcp'] },
      { env: { HM_OFFLINE: '1' }, spawnFn: countingSpawn }
    );
    assert.equal(stdioOffline.status, 'skipped');
    assert.equal(stdioOffline.offline, true);
    assert.equal(stdioOffline.skippedReason, 'offline-mode');
    assert.equal(spawnCalls, 0);

    // Public API runDoctor({ includeLive: true, homeDir, pathEnv, env: { HM_OFFLINE: '1' } }) isolates home/cwd/PATH
    // and preserves caller's HM_OFFLINE=1 across scoped probe env, skipping both HTTP and stdio MCP targets
    const tmpDoctor = makeTempDir('hm-490-doctor-offline-');
    const tmpHome = path.join(tmpDoctor, 'home');
    const tmpCwd = path.join(tmpDoctor, 'cwd');
    const tmpCfg = path.join(tmpDoctor, 'cfg');
    const tmpCache = path.join(tmpDoctor, 'cache');
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(tmpCwd, { recursive: true });
    fs.mkdirSync(tmpCfg, { recursive: true });
    fs.mkdirSync(tmpCache, { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'remote-http': { type: 'http', url: 'https://mcp.example.com/sse' },
          'local-npx': { command: 'npx', args: ['-y', 'example-mcp'] },
        },
      }),
      'utf8'
    );
    try {
      const docRes = await runDoctor({
        homeDir: tmpHome,
        cwd: tmpCwd,
        pathEnv: '',
        configDir: tmpCfg,
        cacheDir: tmpCache,
        disableHostDiscoveryRoots: true,
        includeLive: true,
        env: { HM_OFFLINE: '1' },
      });
      assert.equal(docRes.ok, true);
      const live = docRes.data?.liveProbes;
      assert.ok(live?.enabled, 'liveProbes should be attached and enabled');
      assert.equal(live.summary?.mcpProbed ?? 0, 0, 'offline doctor must not probe any MCP targets');
      assert.equal(live.summary?.mcpFailed ?? 0, 0, 'offline-skipped MCP targets must not count as failed');
      const items = Array.isArray(live.mcpServers) ? live.mcpServers : [];
      const httpTarget = items.find((i) => i.name === 'remote-http');
      const stdioTarget = items.find((i) => i.name === 'local-npx');
      assert.equal(httpTarget?.status, 'skipped');
      assert.equal(httpTarget?.skippedReason, 'offline-mode');
      assert.equal(stdioTarget?.status, 'skipped');
      assert.equal(stdioTarget?.skippedReason, 'offline-mode');
    } finally {
      fs.rmSync(tmpDoctor, { recursive: true, force: true });
    }
  });

  it('public API checkVersions honors saved offlineMode and useGithubToken=false without CLI startup', async () => {
    let fetchCalls = 0;
    const seenAuth = [];
    const mockFetch = async (_url, init) => {
      fetchCalls += 1;
      seenAuth.push(init?.headers?.Authorization || null);
      return new Response(JSON.stringify({ tag_name: 'v2.5.0' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const harnessFixture = [
      {
        id: 'tool-gh',
        name: 'Tool GH',
        installed: true,
        installedVersion: '1.0.0',
        latestSource: { type: 'github', repo: 'example/tool-gh' },
      },
    ];

    const offlineApi = await checkVersions({
      harnesses: harnessFixture,
      force: true,
      skipCacheWrite: true,
      config: { ...DEFAULT_CONFIG, offlineMode: true, useGithubToken: false },
      env: { GITHUB_TOKEN: 'example-api-token-value' },
      fetchFn: mockFetch,
    });
    assert.equal(offlineApi.ok, true);
    assert.equal(fetchCalls, 0, 'API checkVersions must respect config.offlineMode=true');

    const noTokenApi = await checkVersions({
      harnesses: harnessFixture,
      force: true,
      skipCacheWrite: true,
      config: { ...DEFAULT_CONFIG, offlineMode: false, useGithubToken: false },
      env: { GITHUB_TOKEN: 'example-api-token-value' },
      fetchFn: mockFetch,
    });
    assert.equal(noTokenApi.ok, true);
    assert.equal(fetchCalls, 1);
    assert.deepEqual(seenAuth, [null], 'API checkVersions must respect config.useGithubToken=false');
  });
});

describe('#490: HM_NO_GITHUB_AUTH=1 and useGithubToken opt-out', () => {
  it('attaches GITHUB_TOKEN / GH_TOKEN to api.github.com by default and suppresses it on HM_NO_GITHUB_AUTH=1 or useGithubToken=false', () => {
    const apiUrl = 'https://api.github.com/repos/example/repo/releases/latest';
    const tokenEnv = { GITHUB_TOKEN: 'example-github-token-value' };
    const ghTokenEnv = { GH_TOKEN: 'example-gh-token-value' };

    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, tokenEnv), {
      Authorization: 'Bearer example-github-token-value',
    });
    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, ghTokenEnv), {
      Authorization: 'Bearer example-gh-token-value',
    });

    // HM_NO_GITHUB_AUTH=1 disables token attachment
    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, { ...tokenEnv, HM_NO_GITHUB_AUTH: '1' }), {});
    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, { ...ghTokenEnv, HM_NO_GITHUB_AUTH: 'true' }), {});
    assert.equal(isGithubAuthEnabled({ env: { HM_NO_GITHUB_AUTH: '1' } }), false);
    assert.deepEqual(getGithubAuthOverrideReason({ env: { HM_NO_GITHUB_AUTH: '1' } }), {
      locked: true,
      enabled: false,
      source: 'HM_NO_GITHUB_AUTH',
    });

    // config.useGithubToken=false disables token attachment
    setConfigUseGithubToken(false);
    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, tokenEnv), {});
    assert.equal(isGithubAuthEnabled({ env: {} }), false);

    // Explicit opt overrides config
    assert.deepEqual(getGithubApiAuthHeaders(apiUrl, tokenEnv, { useGithubToken: true }), {
      Authorization: 'Bearer example-github-token-value',
    });
  });

  it('prevents fetchJson and checkSelfUpdate from sending Authorization to api.github.com when opted out', async () => {
    const seenAuthHeaders = [];
    const mockFetch = async (_url, init) => {
      seenAuthHeaders.push(init?.headers?.Authorization || null);
      return new Response(JSON.stringify({ tag_name: 'v2.99.0' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const env = { GITHUB_TOKEN: 'example-do-not-send-token', HM_NO_GITHUB_AUTH: '1' };
    await fetchJson('https://api.github.com/repos/example/tool/releases/latest', 2000, { env, fetchFn: mockFetch });

    const tmpDir = makeTempDir('hm-490-gh-optout-');
    try {
      setConfigUseGithubToken(false);
      await checkSelfUpdate({
        force: true,
        cacheFile: path.join(tmpDir, 'su.json'),
        env: { GITHUB_TOKEN: 'example-do-not-send-token' },
        fetchFn: mockFetch,
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.equal(seenAuthHeaders.length, 2);
    assert.deepEqual(seenAuthHeaders, [null, null]);
  });
});

describe('#490: --trace-net / HM_DEBUG_NET=1 redacted live stderr tracing', () => {
  it('logs every outbound request URL + purpose with query strings and proxy credentials redacted', async () => {
    const lines = [];
    setNetworkTraceWriter((line) => lines.push(line));
    setCliTraceNet(true);

    await fetchWithNetPolicy(
      'https://registry.npmjs.org/harness-mgr/latest?token=query-secret-val&key=abc',
      { headers: { Authorization: 'Bearer auth-header-secret-val' } },
      {
        env: {},
        tracePath: true,
        purpose: 'npm version check (harness-mgr)',
        fetchFn: async () => new Response('{"version":"2.10.0"}', { status: 200 }),
      }
    );

    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[hm:net\] GET https:\/\/registry\.npmjs\.org\/harness-mgr\/latest \(npm version check \(harness-mgr\)\)/);
    assert.equal(lines[0].includes('query-secret-val'), false, 'query secrets must never appear in trace output');
    assert.equal(lines[0].includes('auth-header-secret-val'), false, 'auth headers must never appear in trace output');

    // Non-public configured endpoints AND custom raw.githubusercontent.com URLs log origin-only
    const mcpLines = [];
    setNetworkTraceWriter((line) => mcpLines.push(line));
    await fetchWithNetPolicy(
      'https://mcp.example.internal/v1/secret-capability-path-token/sse?k=1',
      {},
      {
        env: {},
        purpose: 'live MCP SSE probe',
        fetchFn: async () => new Response('', { status: 200 }),
      }
    );
    await fetchWithNetPolicy(
      'https://raw.githubusercontent.com/private-org/private-repo/main/registry.json',
      {},
      {
        env: {},
        purpose: 'Discover catalog registry refresh',
        fetchFn: async () => new Response('{}', { status: 200 }),
      }
    );
    assert.equal(mcpLines.length, 2);
    assert.match(mcpLines[0], /\[hm:net\] GET https:\/\/mcp\.example\.internal \(live MCP SSE probe\)/);
    assert.equal(mcpLines[0].includes('secret-capability-path-token'), false);
    assert.match(mcpLines[1], /\[hm:net\] GET https:\/\/raw\.githubusercontent\.com \(Discover catalog registry refresh\)/);
    assert.equal(mcpLines[1].includes('private-repo'), false, 'custom registry paths on public hosts must not leak');

    // Redirect hops on default direct transport are traced (with redirect destinations origin-only)
    const redirLines = [];
    setNetworkTraceWriter((line) => redirLines.push(line));
    let hopCount = 0;
    await fetchWithNetPolicy(
      'https://api.github.com/repos/example/tool/releases/latest',
      {},
      {
        env: {},
        tracePath: true,
        purpose: 'redirect trace test',
        fetchFn: async (u) => {
          hopCount += 1;
          if (hopCount === 1) {
            return new Response(null, {
              status: 302,
              headers: { Location: 'https://github.com/example/tool/releases/tag/v1.0.0' },
            });
          }
          assert.equal(String(u), 'https://github.com/example/tool/releases/tag/v1.0.0');
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(redirLines.length, 2);
    const tracedUrls = redirLines.map((line) => {
      const url = line.split(' ').find((part) => part.startsWith('https:'));
      return url ? new URL(String(url)).href : null;
    });
    assert.deepEqual(tracedUrls, [
      'https://api.github.com/repos/example/tool/releases/latest',
      'https://github.com/',
    ]);
    assert.match(redirLines[1], / \[redirect #1\]/);
  });

  it('activates via HM_DEBUG_NET=1 and logs BLOCKED (offline) when combined with --offline', async () => {
    const lines = [];
    setNetworkTraceWriter((line) => lines.push(line));
    assert.equal(isTraceNetEnabled({ env: { HM_DEBUG_NET: '1' } }), true);
    assert.equal(isTraceNetEnabled({ env: { HM_DEBUG_NET: '0' } }), false);

    setCliOfflineMode(true);
    await assert.rejects(
      () =>
        fetchWithNetPolicy(
          'https://api.github.com/repos/example/tool/releases/latest?api_key=leakme',
          {},
          { env: { HM_DEBUG_NET: '1' }, tracePath: true, purpose: 'GitHub release check' }
        ),
      (err) => isOfflineError(err)
    );

    assert.equal(lines.length, 1);
    assert.match(lines[0], /\[hm:net\] BLOCKED \(offline\) GET https:\/\/api\.github\.com\/repos\/example\/tool\/releases\/latest \(GitHub release check\)/);
    assert.equal(lines[0].includes('leakme'), false);
  });

  it('CLI --trace-net + --offline emits redacted trace line to stderr', () => {
    const tmpDir = makeTempDir('hm-490-trace-cli-');
    try {
      const res = runHmCliCaptureBoth(['self-update', '--check', '--offline', '--trace-net', '--json'], {
        HM_CONFIG_DIR: tmpDir,
      });
      assert.match(res.stderr, /\[hm:net\] BLOCKED \(offline\) GET https:\/\//);
      assert.match(res.stderr, /self-update check/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('#490: Minimal standardized User-Agent (harness-mgr/<version>)', () => {
  it('formats minimal User-Agent without OS, arch, or Node.js fingerprint', () => {
    const ver = getAppVersion();
    const ua = getMinimalUserAgent();
    assert.equal(ua, `harness-mgr/${ver}`);
    assert.equal(getMinimalUserAgent('v3.4.5'), 'harness-mgr/3.4.5');
    assert.doesNotMatch(ua, /node|darwin|linux|win32|arm64|x64/i);
  });

  it('sends harness-mgr/<version> consistently across versions.js, self-update.js, and registry.js', async () => {
    const expectedUa = `harness-mgr/${getAppVersion()}`;
    const observed = [];
    const mockFetch = async (url, init) => {
      observed.push({ url: String(url), ua: init?.headers?.['User-Agent'] || null });
      if (String(url).includes('/releases/latest') && init?.method === 'HEAD') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://github.com/example/tool/releases/tag/v1.2.3' },
        });
      }
      if (String(url).includes('registry.json')) {
        return new Response(JSON.stringify({ schemaVersion: 1, updatedAt: '2026-01-01', entries: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ version: '1.2.3', tag_name: 'v1.2.3' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const tmpDir = makeTempDir('hm-490-ua-');
    try {
      await withIsolatedProcessDirs(tmpDir, async () => {
        await fetchJson('https://registry.npmjs.org/example/latest', 2000, { env: {}, offline: false, fetchFn: mockFetch });
        await resolveGithubLatestReleaseRedirect('example/tool', { env: {}, offline: false, fetchFn: mockFetch });
        await checkSelfUpdate({ force: true, cacheFile: path.join(tmpDir, 'su.json'), env: {}, fetchFn: mockFetch });
        await refreshRemoteRegistry({ force: true, cacheDir: tmpDir, env: {}, offline: false, fetchFn: mockFetch });
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.equal(observed.length >= 4, true);
    for (const entry of observed) {
      assert.equal(entry.ua, expectedUa, `Expected minimal User-Agent for ${entry.url}, got ${entry.ua}`);
    }
  });
});

describe('#490: Config, Preferences, Environment GUID, Bug-Report GUID toggle, and local-data wipe', () => {
  it('registers offlineMode and useGithubToken in config defaults, normalization, registry, and CLI', () => {
    assert.equal(DEFAULT_CONFIG.offlineMode, false);
    assert.equal(DEFAULT_CONFIG.useGithubToken, true);
    assert.equal(normalizeConfig({ offlineMode: true, useGithubToken: false }).offlineMode, true);
    assert.equal(normalizeConfig({ offlineMode: true, useGithubToken: false }).useGithubToken, false);
    assert.equal(normalizeConfig({ offlineMode: 'bad', useGithubToken: 123 }).offlineMode, false);
    assert.equal(normalizeConfig({ offlineMode: 'bad', useGithubToken: 123 }).useGithubToken, true);
    assert.ok(CONFIG_KEY_REGISTRY.some((k) => k.name === 'offline'));
    assert.ok(CONFIG_KEY_REGISTRY.some((k) => k.name === 'github-token'));
    assert.ok(getConfigSubactions().includes('offline'));
    assert.ok(getConfigSubactions().includes('github-token'));

    const tmpDir = makeTempDir('hm-490-cfg-cli-');
    try {
      const offRes = runHmCli(['config', 'offline', 'on', '--json'], { HM_CONFIG_DIR: tmpDir });
      assert.equal(offRes.status, 0);
      assert.equal(JSON.parse(offRes.stdout).value, true);

      const ghRes = runHmCli(['config', 'github-token', 'off', '--json'], { HM_CONFIG_DIR: tmpDir });
      assert.equal(ghRes.status, 0);
      assert.equal(JSON.parse(ghRes.stdout).value, false);

      const showRes = runHmCli(['config', 'show', '--json'], { HM_CONFIG_DIR: tmpDir });
      assert.equal(showRes.status, 0);
      const shown = JSON.parse(showRes.stdout).config;
      assert.equal(shown.offlineMode, true);
      assert.equal(shown.useGithubToken, false);

      // Active env overrides are reported distinctly from saved values
      const overrideOff = runHmCli(['config', 'offline', 'on', '--json'], { HM_CONFIG_DIR: tmpDir, HM_OFFLINE: '0' });
      assert.equal(overrideOff.status, 0);
      const overrideOffJson = JSON.parse(overrideOff.stdout);
      assert.equal(overrideOffJson.value, true);
      assert.equal(overrideOffJson.effective, false);
      assert.equal(overrideOffJson.overriddenBy, 'HM_OFFLINE');

      const overrideGh = runHmCli(['config', 'github-token', 'on', '--json'], { HM_CONFIG_DIR: tmpDir, HM_NO_GITHUB_AUTH: '1' });
      assert.equal(overrideGh.status, 0);
      const overrideGhJson = JSON.parse(overrideGh.stdout);
      assert.equal(overrideGhJson.value, true);
      assert.equal(overrideGhJson.effective, false);
      assert.equal(overrideGhJson.overriddenBy, 'HM_NO_GITHUB_AUTH');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('displays (Enter: regenerate) on Environment GUID in Preferences, clears on Backspace/r, and confirms Clear Local Caches & Activity Log', () => {
    const sampleGuid = '12345678-1234-4123-8123-123456789abc';
    const sm = createSettingsModalState(
      { ...DEFAULT_CONFIG, environmentId: sampleGuid },
      [],
      {
        sessionOverrides: {
          offlineMode: true,
          offlineModeSource: '--offline',
          offlineModeLocked: true,
          useGithubToken: false,
          useGithubTokenSource: 'HM_NO_GITHUB_AUTH',
          useGithubTokenLocked: true,
        },
      }
    );

    const rows = getSettingsRows(sm, 'Copper Slate');
    const envRow = rows.find((r) => r.key === 'environmentId');
    assert.ok(envRow);
    assert.equal(envRow.displayValue, '12345678... (Enter: regenerate)');

    const offlineRow = rows.find((r) => r.key === 'offlineMode');
    assert.ok(offlineRow);
    assert.match(offlineRow.displayValue, /ON \(--offline/);

    const ghRow = rows.find((r) => r.key === 'useGithubToken');
    assert.ok(ghRow);
    assert.match(ghRow.displayValue, /OFF \(HM_NO_GITHUB_AUTH/);

    const clearRow = rows.find((r) => r.key === 'clearLocalData');
    assert.ok(clearRow);
    assert.equal(clearRow.kind, 'clear-local-data');

    // Navigate to Catalog & Advanced (category index 4)
    sm.categoryIdx = 4;
    const advRows = rows.filter((r) => r.categoryId === 'advanced');
    const envIdx = advRows.findIndex((r) => r.key === 'environmentId');
    sm.selected = envIdx;

    const patches = [];
    const notices = [];
    const callbacks = {
      onSavePatch: (p) => patches.push(p),
      onNotice: (level, text) => notices.push({ level, text }),
    };

    // Enter regenerates GUID
    handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
    assert.equal(patches.length, 1);
    assert.ok(patches[0].environmentId && patches[0].environmentId !== sampleGuid);

    // 'r' clears GUID
    handleSettingsModalKey(sm, 'r', { name: 'r' }, callbacks);
    assert.equal(sm.configSnapshot.environmentId, null);
    const updatedEnvRow = getSettingsRows(sm, 'Copper Slate').find((r) => r.key === 'environmentId');
    assert.equal(updatedEnvRow.displayValue, 'Not set (Enter: regenerate)');

    // Enter on clearLocalData opens confirmation modal with Cancel selected by default
    const clearIdx = advRows.findIndex((r) => r.key === 'clearLocalData');
    sm.selected = clearIdx;
    let clearedCount = 0;
    handleSettingsModalKey(sm, '\r', { name: 'return' }, { ...callbacks, onClearLocalData: () => { clearedCount += 1; } });
    assert.equal(sm.mode, 'confirm-clear-data');
    assert.equal(sm.confirmSelected, 1);

    const confirmBuilt = buildSettingsModal(sm, 90, 26, 'Copper Slate');
    const renderedText = stripAnsi(confirmBuilt.lines.join('\n'));
    assert.match(renderedText, /Clear Local Caches & Activity Log/i);

    // 'y' confirms and triggers onClearLocalData
    handleSettingsModalKey(sm, 'y', { name: 'y' }, { ...callbacks, onClearLocalData: () => { clearedCount += 1; } });
    assert.equal(sm.mode, 'main');
    assert.equal(clearedCount, 1);
  });

  it('clearLocalCachesAndActivityLog wipes caches & activity.jsonl while preserving config.json and backups', () => {
    const configDir = makeTempDir('hm-490-wipe-cfg-');
    const cacheDir = makeTempDir('hm-490-wipe-cache-');
    try {
      fs.writeFileSync(path.join(configDir, 'config.json'), '{"offlineMode":false}', 'utf8');
      fs.writeFileSync(path.join(configDir, 'inventory-cache.json'), '{}', 'utf8');
      fs.mkdirSync(path.join(configDir, 'backups'), { recursive: true });
      fs.writeFileSync(path.join(configDir, 'backups', 'keep.json'), '{}', 'utf8');
      appendActivity({ source: 'cli', action: 'config', outcome: 'ok', summary: 'test entry' }, { configDir });

      fs.writeFileSync(path.join(cacheDir, 'version-cache.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(cacheDir, 'self-update-cache.json'), '{}', 'utf8');
      fs.mkdirSync(path.join(cacheDir, 'registry-cache'), { recursive: true });
      fs.writeFileSync(path.join(cacheDir, 'registry-cache', 'snap.json'), '{}', 'utf8');

      assert.equal(readActivityLog({ configDir }).entries.length, 1);

      const res = clearLocalCachesAndActivityLog({ configDir, cacheDir });
      assert.equal(res.ok, true);
      assert.equal(res.activityCleared, true);
      assert.equal(fs.existsSync(path.join(configDir, 'config.json')), true, 'config.json must be preserved');
      assert.equal(fs.existsSync(path.join(configDir, 'backups', 'keep.json')), true, 'backups must be preserved');
      assert.equal(fs.existsSync(path.join(configDir, 'activity.jsonl')), false);
      assert.equal(fs.existsSync(path.join(configDir, 'inventory-cache.json')), false);
      assert.equal(fs.existsSync(path.join(cacheDir, 'version-cache.json')), false);
      assert.equal(fs.existsSync(path.join(cacheDir, 'self-update-cache.json')), false);
      assert.equal(fs.existsSync(path.join(cacheDir, 'registry-cache')), false);

      // Unrelated registry-cache directory inside custom configDir must NOT be deleted
      fs.mkdirSync(path.join(configDir, 'registry-cache'), { recursive: true });
      fs.writeFileSync(path.join(configDir, 'registry-cache', 'other-app.json'), '{}', 'utf8');
      clearLocalCachesAndActivityLog({ configDir, cacheDir });
      assert.equal(fs.existsSync(path.join(configDir, 'registry-cache', 'other-app.json')), true);

      // Symlinked configDir root must fail closed BEFORE deleting anything in its target
      const targetDir = makeTempDir('hm-490-symlink-target-');
      const linkParent = makeTempDir('hm-490-symlink-parent-');
      const linkDir = path.join(linkParent, 'cfg-link');
      try {
        appendActivity({ source: 'cli', action: 'config', outcome: 'ok', summary: 'must survive' }, { configDir: targetDir });
        fs.writeFileSync(path.join(targetDir, 'inventory-cache.json'), '{}', 'utf8');
        fs.symlinkSync(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
        const linkRes = clearLocalCachesAndActivityLog({ configDir: linkDir, cacheDir });
        assert.equal(linkRes.ok, false);
        assert.equal(fs.existsSync(path.join(targetDir, 'activity.jsonl')), true, 'symlink target activity.jsonl must stay untouched');
        assert.equal(fs.existsSync(path.join(targetDir, 'inventory-cache.json')), true, 'symlink target inventory-cache.json must stay untouched');
      } finally {
        fs.rmSync(linkParent, { recursive: true, force: true });
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('hm log --clear --yes wipes local activity.jsonl cleanly', () => {
    const tmpDir = makeTempDir('hm-490-log-clear-');
    try {
      appendActivity({ source: 'cli', action: 'config', outcome: 'ok', summary: 'seeded entry' }, { configDir: tmpDir });
      assert.equal(readActivityLog({ configDir: tmpDir }).entries.length, 1);

      const res = runHmCli(['log', '--clear', '--yes', '--json'], { HM_CONFIG_DIR: tmpDir });
      assert.equal(res.status, 0);
      assert.equal(JSON.parse(res.stdout).cleared, true);
      assert.equal(readActivityLog({ configDir: tmpDir }).entries.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('bug-report preview shows GUID: ON/OFF badge and toggles Environment GUID via [U]', async () => {
    const guid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const draft = buildBugReportDraft({
      contextKind: 'general',
      config: { ...DEFAULT_CONFIG, environmentId: guid, shareEnvironmentId: true },
      environmentId: guid,
    });
    assert.equal(draft.includeEnvironmentId, true);
    assert.match(draft.body, new RegExp(guid));

    const renderedOn = stripAnsi(renderBugReportModal(draft, 96, 24).join('\n'));
    assert.match(renderedOn, /GUID: ON/);
    assert.match(renderedOn, /guid:on/);

    const draftOff = rebuildBugReportDraftWithEnvironmentId(draft, false);
    assert.equal(draftOff.includeEnvironmentId, false);
    assert.equal(draftOff.body.includes(guid), false);
    assert.match(draftOff.body, /Environment GUID:.*opted out/);

    const renderedOff = stripAnsi(renderBugReportModal(draftOff, 96, 24).join('\n'));
    assert.match(renderedOff, /GUID: OFF/);
    assert.match(renderedOff, /guid:off/);

    // Keypress 'u' invokes toggleBugReportGuid
    let toggled = false;
    const consumed = await handleBugReportModalKeypress(
      {
        state: { bugReportModal: { ...draft, submitting: false, editingDescription: false } },
        runtime: { lastHitMap: {} },
        core: { setNotice: () => {}, copyTextToClipboard: () => {}, render: () => {} },
        actions: { toggleBugReportGuid: () => { toggled = true; } },
      },
      'u',
      { name: 'u' }
    );
    assert.equal(consumed, true);
    assert.equal(toggled, true);

    // Remote diagnostic bundle that opted out of GUID must NOT be overwritten with local client's GUID
    const remoteDraft = buildBugReportDraft({
      contextKind: 'general',
      config: { ...DEFAULT_CONFIG, environmentId: guid, shareEnvironmentId: true },
      includeDiagnostics: true,
      diagnosticsBundle: {
        environment: {
          appVersion: '2.10.0',
          platform: 'linux',
          arch: 'x64',
          nodeVersion: 'v22.0.0',
          environmentId: null,
          environmentIdOptedOut: true,
        },
        harnesses: [],
        ecosystem: {},
      },
    });
    assert.equal(remoteDraft.includeEnvironmentId, false);
    assert.equal(remoteDraft.body.includes(guid), false, 'local client GUID must never be substituted into a remote opted-out bundle');

    // Editing description after toggling GUID preserves the toggled GUID state
    const editedAfterToggle = rebuildBugReportDraftWithDescription(
      { ...draftOff, _draftOpts: { contextKind: 'general', config: { ...DEFAULT_CONFIG, environmentId: guid, shareEnvironmentId: true }, environmentId: guid } },
      'Custom bug description'
    );
    assert.equal(editedAfterToggle.includeEnvironmentId, false);
    assert.equal(editedAfterToggle.body.includes(guid), false);
    assert.match(editedAfterToggle.body, /Custom bug description/);
  });

  it('preserves offline status on utility refresh, invalidates in-flight registry refresh on wipe, and preserves >5 redirects under --trace-net', async () => {
    // 1. checkUtilityLatestVersions copies latestCheckStatus='offline' back to utility rows
    const utils = [
      {
        id: 'util-test',
        name: 'Test Utility',
        installed: true,
        version: '1.0.0',
        inPath: true,
        npmPkg: 'example-util-pkg',
      },
    ];
    await checkUtilityLatestVersions(utils, { force: true, env: { HM_OFFLINE: '1' } });
    assert.equal(utils[0].latestCheckStatus, 'offline');

    // 2. clearInMemoryRegistryCache invalidates an in-flight refreshRemoteRegistry so it cannot repopulate disk/memory
    const tmpCache = makeTempDir('hm-490-reg-wipe-race-');
    try {
      await withIsolatedProcessDirs(tmpCache, async () => {
        let releaseFetch;
        const fetchStarted = new Promise((resolve) => {
          releaseFetch = resolve;
        });
        let resolveResponse;
        const responseGate = new Promise((resolve) => {
          resolveResponse = resolve;
        });
        const targetUrl = 'https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/catalog/registry.json';
        const pendingRefresh = refreshRemoteRegistry({
          force: true,
          registryUrl: targetUrl,
          cacheDir: tmpCache,
          env: {},
          offline: false,
          fetchFn: async () => {
            releaseFetch();
            await responseGate;
            return new Response(
              JSON.stringify({
                schemaVersion: 1,
                updatedAt: '2026-01-01',
                harnesses: [],
                apps: [],
                utilities: [],
                mcps: [],
                skills: [],
                lsps: [],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          },
        });
        await fetchStarted;
        clearInMemoryRegistryCache(tmpCache);
        resolveResponse();
        const refreshRes = await pendingRefresh;
        assert.equal(refreshRes.stale, true);
        assert.equal(refreshRes.persisted, false);
        const cacheFile = getRegistryCacheFilePath(targetUrl, tmpCache);
        assert.equal(fs.existsSync(cacheFile), false, 'stale in-flight refresh must not recreate wiped cache file');
      });
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }

    // 3. --trace-net preserves Fetch default redirect limit (>5 redirects) when no explicit maxRedirects or proxy is set
    const lines = [];
    setNetworkTraceWriter((line) => lines.push(line));
    let hops = 0;
    const res = await fetchWithNetPolicy(
      'https://redirect-chain.example.com/start',
      {},
      {
        env: {},
        traceNet: true,
        purpose: 'Redirect parity test',
        fetchFn: async () => {
          hops += 1;
          if (hops <= 6) {
            return new Response(null, {
              status: 302,
              headers: { location: `https://redirect-chain.example.com/hop-${hops}` },
            });
          }
          return new Response('ok', { status: 200 });
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(hops, 7);
    assert.equal(lines.length, 7);

    // 4. Query strings in custom source.repo never leak into --trace-net purpose descriptions
    const leakLines = [];
    setNetworkTraceWriter((line) => leakLines.push(line));
    await checkLatestVersions(
      [
        {
          id: 'custom-gh',
          installed: true,
          installedVersion: '1.0.0',
          latestSource: { type: 'github', repo: 'owner/repo?secret_param=should_never_leak' },
        },
      ],
      { force: true, includeStars: false, env: { HM_OFFLINE: '1', HM_DEBUG_NET: '1' }, skipCacheWrite: true }
    );
    assert.ok(leakLines.length >= 1);
    for (const l of leakLines) {
      assert.equal(l.includes('should_never_leak'), false, `Query value leaked into trace: ${l}`);
      assert.equal(l.includes('secret_param'), false, `Query key leaked into trace: ${l}`);
    }

    // 5. clearLocalCachesAndActivityLog refuses recursive cache deletion overlapping configDir or backupDir
    const overlapBase = makeTempDir('hm-490-overlap-');
    try {
      const cacheRoot = path.join(overlapBase, 'cache');
      const nestedBackup = path.join(cacheRoot, 'registry-cache', 'backups');
      fs.mkdirSync(nestedBackup, { recursive: true });
      const sentinel = path.join(nestedBackup, 'snapshot.json');
      fs.writeFileSync(sentinel, '{"keep":true}', 'utf8');
      const overlapRes = clearLocalCachesAndActivityLog({
        configDir: path.join(overlapBase, 'cfg'),
        cacheDir: cacheRoot,
        backupDir: nestedBackup,
      });
      assert.equal(overlapRes.ok, false);
      assert.equal(fs.existsSync(sentinel), true, 'overlapping backup directory must never be deleted');
    } finally {
      fs.rmSync(overlapBase, { recursive: true, force: true });
    }

    // 6. Bug report modal renders distinct offline state without [O] Browser or [I] Install gh
    const offlineRendered = stripAnsi(
      renderBugReportModal(
        {
          title: 'Bug report',
          body: 'Sample body',
          contextKind: 'general',
          bugReportEnabled: true,
          includeDiagnostics: false,
          includeEnvironmentId: true,
          ghStatus: 'offline',
          ghInstallAction: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
          scrollOffset: 0,
        },
        100,
        24,
        { ascii: true }
      ).join('\n')
    );
    assert.match(offlineRendered, /offline mode/i);
    assert.doesNotMatch(offlineRendered, /Install gh/);
    assert.doesNotMatch(offlineRendered, /Open in Browser/);

    // 7. Turning Offline Mode on mid-request stops subsequent redirect hops, and offline debug logs redact private paths
    const debugEvents = [];
    let hopCount = 0;
    await assert.rejects(
      fetchWithNetPolicy(
        'https://private.example.com/capability/secret-path-value',
        {},
        {
          env: {},
          maxRedirects: 3,
          debugLog: (ev, details) => debugEvents.push({ ev, details }),
          fetchFn: async () => {
            hopCount += 1;
            setConfigOfflineMode(true);
            return new Response(null, {
              status: 302,
              headers: { location: 'https://other.example.com/secret-hop' },
            });
          },
        }
      ),
      (err) => isOfflineError(err)
    );
    assert.equal(hopCount, 1, 'redirect hop must not execute after offline mode turns on mid-request');
    const offlineDbg = debugEvents.find((e) => e.ev === 'net:offline');
    assert.ok(offlineDbg);
    assert.equal(String(offlineDbg.details?.url || '').includes('secret-hop'), false);
    setConfigOfflineMode(false);

    // 8. Detached `hm remote spawn --trace-net` rejects cleanly with --foreground guidance
    const spawnTmp = makeTempDir('hm-490-rspawn-');
    try {
      const spawnTraceRes = runHmCliCaptureBoth(['remote', 'spawn', '--trace-net'], { HM_CONFIG_DIR: spawnTmp });
      assert.notEqual(spawnTraceRes.status, 0);
      assert.match(spawnTraceRes.stderr, /--foreground/);
    } finally {
      fs.rmSync(spawnTmp, { recursive: true, force: true });
    }

    // 9. Configured MCP server name containing a secret URL never leaks into --trace-net purpose
    const mcpTraceLines = [];
    setNetworkTraceWriter((line) => mcpTraceLines.push(line));
    await probeHttpMcpServer(
      {
        name: 'https://mcp.example.com/secret/token=do_not_leak_mcp_name',
        transport: 'http',
        url: 'https://mcp.example.com/rpc',
        harnessId: 'claude',
      },
      { env: { HM_OFFLINE: '1', HM_DEBUG_NET: '1' } }
    );
    assert.ok(mcpTraceLines.length >= 1);
    for (const l of mcpTraceLines) {
      assert.equal(l.includes('do_not_leak_mcp_name'), false, `MCP server name leaked into trace: ${l}`);
    }

    // 10. Invalid npm package identifier never leaks encoded query into URL path trace
    const npmLeakLines = [];
    setNetworkTraceWriter((line) => npmLeakLines.push(line));
    await checkLatestVersions(
      [
        {
          id: 'custom-npm',
          installed: true,
          installedVersion: '1.0.0',
          latestSource: { type: 'npm', pkg: 'example?token=secret_npm_val' },
        },
      ],
      { force: true, includeStars: false, env: { HM_OFFLINE: '1', HM_DEBUG_NET: '1' }, skipCacheWrite: true }
    );
    assert.ok(npmLeakLines.length >= 1);
    for (const l of npmLeakLines) {
      assert.equal(l.includes('secret_npm_val'), false, `Invalid npm slug leaked into trace: ${l}`);
    }

    // 11. Active response stream is aborted when Offline Mode is enabled mid-read
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1'));
        setConfigOfflineMode(true);
      },
    });
    const activeRes = await fetchWithNetPolicy(
      'https://stream.example.com/data',
      {},
      {
        env: {},
        fetchFn: async () => new Response(stream, { status: 200 }),
      }
    );
    await assert.rejects(activeRes.text(), (err) => isOfflineError(err) || err?.name === 'AbortError');
    setConfigOfflineMode(false);

    // 12. Tracing preserves RequestInit options such as `cache`
    let seenCacheOpt = null;
    await fetchWithNetPolicy(
      'https://registry.npmjs.org/example/latest',
      { cache: 'no-store' },
      {
        env: {},
        traceNet: true,
        fetchFn: async (_url, init) => {
          seenCacheOpt = init?.cache ?? null;
          return new Response('{}', { status: 200 });
        },
      }
    );
    assert.equal(seenCacheOpt, 'no-store');

    // 13. API checkVersions honors selected online config (`offlineMode: false`) over stale module offline default
    setConfigOfflineMode(true);
    let onlineCfgFetches = 0;
    const onlineCfgRes = await checkVersions({
      harnesses: [
        {
          id: 'tool-online',
          name: 'Tool Online',
          installed: true,
          installedVersion: '1.0.0',
          latestSource: { type: 'npm', pkg: 'example-online' },
        },
      ],
      config: { ...DEFAULT_CONFIG, offlineMode: false },
      env: {},
      force: true,
      skipCacheWrite: true,
      fetchFn: async () => {
        onlineCfgFetches += 1;
        return new Response(JSON.stringify({ version: '2.0.0' }), { status: 200 });
      },
    });
    setConfigOfflineMode(false);
    assert.equal(onlineCfgRes.ok, true);
    assert.equal(onlineCfgFetches, 1);

    // 14. summarizeManualRefreshNotice reports offline-skipped version checks explicitly
    const offlineNotice = summarizeManualRefreshNotice({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude',
          latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
          latestCheckStatus: 'offline',
          latestCheckFailed: false,
          latestVersion: '1.0.0',
        },
      ],
      catalogSuperseded: true,
    });
    assert.equal(offlineNotice.level, 'warn');
    assert.match(offlineNotice.text, /offline/i);
    assert.match(offlineNotice.text, /1 cached/);

    // 15. buildWslProbeScript({ offline: true }) collects paths without executing `--version` probes
    const wslOfflineScript = buildWslProbeScript({ offline: true, registry: { lsps: [] } });
    assert.equal(wslOfflineScript.includes('"$p" --version'), false);
    const wslOnlineScript = buildWslProbeScript({ offline: false, registry: { lsps: [] } });
    assert.equal(wslOnlineScript.includes('"$p" --version'), true);

    // 16. Turning GUID OFF scrubs the GUID from preview excerpts & GitHub issue URL as well as environment section
    const previewGuid = 'deadbeef-1234-4567-89ab-cdef01234567';
    const previewDraft = buildBugReportDraft({
      contextKind: 'preview',
      includeEnvironmentId: false,
      environmentId: previewGuid,
      config: { ...DEFAULT_CONFIG, environmentId: previewGuid, shareEnvironmentId: false },
      textModal: {
        title: 'Remote Control Connection Info',
        lines: [`Environment GUID: ${previewGuid}`, `Session env=deadbeef active`],
      },
    });
    assert.equal(previewDraft.includeEnvironmentId, false);
    assert.equal(previewDraft.body.includes(previewGuid), false, 'full GUID must be scrubbed from preview excerpt');
    assert.equal(previewDraft.githubUrl.includes(previewGuid), false, 'full GUID must be scrubbed from githubUrl');
    assert.equal(previewDraft.body.includes('env=deadbeef'), false, '8-char GUID prefix must be scrubbed from preview excerpt');
  });
});

describe('#490: PRIVACY.md, README.md, SECURITY.md, and global flags wiring', () => {
  it('registers --offline and --trace-net in GLOBAL_FLAGS, FLAG_DESCRIPTIONS, parseCliArgs, and createCliContext', () => {
    assert.ok(GLOBAL_FLAGS.includes('--offline'));
    assert.ok(GLOBAL_FLAGS.includes('--trace-net'));
    assert.ok(FLAG_DESCRIPTIONS['--offline']);
    assert.ok(FLAG_DESCRIPTIONS['--trace-net']);

    const parsed = parseCliArgs(['status', '--offline', '--trace-net']);
    const ctx = createCliContext(parsed);
    assert.equal(ctx.offlineMode, true);
    assert.equal(ctx.traceNet, true);
  });

  it('ships PRIVACY.md linked from README.md and updates SECURITY.md for hm mcp-server --allow-write', () => {
    const privacyPath = path.join(REPO_ROOT, 'PRIVACY.md');
    assert.equal(fs.existsSync(privacyPath), true, 'PRIVACY.md must exist');
    const privacy = fs.readFileSync(privacyPath, 'utf8');
    for (const token of [
      'npm run trust:check',
      '--offline',
      'HM_OFFLINE=1',
      '--trace-net',
      'HM_DEBUG_NET=1',
      'HM_NO_GITHUB_AUTH=1',
      'useGithubToken',
      'registry.npmjs.org',
      'pypi.org',
      'api.github.com',
      'github.com',
      'activity.jsonl',
      'hm log --clear',
      'hm config purge',
    ]) {
      assert.ok(privacy.includes(token), `PRIVACY.md must document ${token}`);
    }

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.match(readme, /\[Privacy\]\(\.\/PRIVACY\.md\)/);

    const security = fs.readFileSync(path.join(REPO_ROOT, 'SECURITY.md'), 'utf8');
    assert.match(security, /hm mcp-server --allow-write/);
    assert.match(security, /hm_backup_create/);
    assert.match(security, /hm_doctor_fix/);
  });

  it('skips native CLI auth status probes offline, protects symlinked config.json from individual cache deletion, respects live wipe locks, and guards inventory cache commits', async (t) => {
    const suiteRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-490-r12-'));
    t.after(() => {
      try {
        fs.rmSync(suiteRoot, { recursive: true, force: true });
      } catch {}
    });
    const subDir = (name) => {
      const p = path.join(suiteRoot, name);
      fs.mkdirSync(p, { recursive: true });
      return p;
    };

    // Lock fixtures: create exclusively and owner-only; read presence from the parent listing.
    const exclusive = { encoding: 'utf8', flag: 'wx', mode: 0o600 };
    const isListed = (p) => fs.readdirSync(path.dirname(p)).includes(path.basename(p));

    // 1. probeTier1AuthHealth & runDoctorLiveProbes skip native auth CLI probes in offline mode
    //    and recheck offline mode between consecutive probes
    let spawned = 0;
    const fakeCapture = async () => {
      spawned += 1;
      return { ok: true, code: 0, stdout: 'Authenticated', stderr: '' };
    };
    const fakeHarnesses = [
      { id: 'claude', name: 'Claude Code', installed: true, activePath: '/usr/local/bin/claude' },
    ];
    const tmpHome = subDir('auth-offline');
    const authRes = await probeTier1AuthHealth({
      harnesses: fakeHarnesses,
      homeDir: tmpHome,
      cwd: tmpHome,
      env: {},
      offline: true,
      captureSubprocess: fakeCapture,
    });
    assert.equal(spawned, 0, 'offline probeTier1AuthHealth must not spawn native auth CLI');
    const claudeAuth = authRes.auth.find((a) => a.harnessId === 'claude');
    assert.equal(claudeAuth?.cliStatus, 'skipped');

    const liveRes = await runDoctorLiveProbes({
      harnesses: fakeHarnesses,
      servers: [],
      homeDir: tmpHome,
      cwd: tmpHome,
      env: {},
      offline: true,
      captureSubprocess: fakeCapture,
    });
    assert.equal(spawned, 0, 'offline runDoctorLiveProbes must propagate offline to probeTier1AuthHealth');
    assert.equal(liveRes.auth.find((a) => a.harnessId === 'claude')?.cliStatus, 'skipped');

    // 2. clearLocalCachesAndActivityLog refuses to delete an individual cache file targeted by symlinked config.json
    if (process.platform !== 'win32') {
      const root = subDir('cfg-symlink-file');
      const cfgDir = path.join(root, 'cfg');
      const cacheDir = path.join(root, 'cache');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const targetCacheFile = path.join(cacheDir, 'version-cache.json');
      fs.writeFileSync(targetCacheFile, JSON.stringify({ theme: 'dark' }), 'utf8');
      fs.symlinkSync(targetCacheFile, path.join(cfgDir, 'config.json'));
      const wipeRes = clearLocalCachesAndActivityLog({ configDir: cfgDir, cacheDir });
      assert.equal(wipeRes.ok, false, 'wipe must abort when config.json points to a planned cache file');
      assert.equal(fs.existsSync(targetCacheFile), true, 'target file referenced by config.json must stay intact');
    }

    // 3. withCacheWipeLock never reclaims a stale-mtime lock held by a live PID and refuses symlinks
    const lockParent = subDir('live-lock');
    const lockDir = path.join(lockParent, 'cache');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockFile = getCacheWipeLockPath(lockDir, { create: true });
    assert.ok(lockFile, 'external cache wipe lock path must resolve');
    fs.writeFileSync(lockFile, `${process.pid}:deadbeefcafebabe\n`, exclusive);
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, oldTime, oldTime);
    let ranBody = false;
    try {
      const lockResult = withCacheWipeLock(
        lockDir,
        () => {
          ranBody = true;
          return 'ran';
        },
        { busyValue: 'busy' }
      );
      assert.equal(lockResult, 'busy', 'lock owned by live PID must not be reclaimed solely due to old mtime');
      assert.equal(ranBody, false);
      assert.equal(isListed(lockFile), true, 'live owner lock file must remain untouched');
    } finally {
      try {
        fs.unlinkSync(lockFile);
      } catch {}
    }

    // 3b. Dead primary lock is recovered cleanly via exclusive recovery guard; existing recovery guard stays untouched
    const recoverLockFile = getCacheWipeLockPath(lockDir, { create: true });
    assert.ok(recoverLockFile);
    const recoverGuardFile = recoverLockFile.replace(/\.lock$/, '.recover.lock');
    const deadPid = 999999999;
    fs.writeFileSync(recoverLockFile, `${deadPid}:deadlocktok\n`, exclusive);
    fs.utimesSync(recoverLockFile, oldTime, oldTime);
    let recovered = false;
    const recRes = withCacheWipeLock(
      lockDir,
      () => {
        recovered = true;
        return 'ok';
      },
      { busyValue: 'busy' }
    );
    assert.equal(recRes, 'ok', 'dead primary lock must be reclaimed cleanly');
    assert.equal(recovered, true);
    assert.equal(isListed(recoverLockFile), false);
    assert.equal(isListed(recoverGuardFile), false);

    // Existing recovery guard must remain in place rather than being renamed non-atomically
    fs.writeFileSync(recoverLockFile, `${deadPid}:deadlocktok\n`, exclusive);
    fs.writeFileSync(recoverGuardFile, `${deadPid}:existingguard\n`, exclusive);
    fs.utimesSync(recoverLockFile, oldTime, oldTime);
    fs.utimesSync(recoverGuardFile, oldTime, oldTime);
    try {
      const blockedRes = withCacheWipeLock(lockDir, () => 'should-not-run', { busyValue: 'busy' });
      assert.equal(blockedRes, 'busy');
      assert.equal(isListed(recoverGuardFile), true, 'existing recovery guard must stay intact');
    } finally {
      try {
        fs.unlinkSync(recoverLockFile);
      } catch {}
      try {
        fs.unlinkSync(recoverGuardFile);
      } catch {}
    }

    if (process.platform !== 'win32') {
      const symRoot = subDir('lock-symlink');
      const realTarget = path.join(symRoot, 'real');
      const symTarget = path.join(symRoot, 'link');
      fs.mkdirSync(realTarget, { recursive: true });
      fs.symlinkSync(realTarget, symTarget);
      let symRan = false;
      let symErr = null;
      withCacheWipeLock(
        symTarget,
        () => {
          symRan = true;
        },
        {
          onError: (reason) => {
            symErr = reason;
          },
        }
      );
      assert.equal(symRan, false, 'withCacheWipeLock must never execute callback on a symlink target');
      assert.match(String(symErr || ''), /symlink/i);

      // 3c. Writable cache dir inside a read-only parent falls back to a private user-writable coord dir
      if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
        const roParent = subDir('ro-parent');
        const writableChild = path.join(roParent, 'config');
        fs.mkdirSync(writableChild, { recursive: true });
        fs.chmodSync(roParent, 0o500);
        t.after(() => {
          try {
            fs.chmodSync(roParent, 0o700);
          } catch {}
        });
        try {
          const roRes = saveInventoryCache(
            { harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0' }] },
            { configDir: writableChild, fsOps: null }
          );
          assert.equal(roRes.ok, true, 'writable configDir under read-only parent must still lock and save');
          assert.equal(fs.existsSync(path.join(writableChild, 'inventory-cache.json')), true);
        } finally {
          fs.chmodSync(roParent, 0o700);
        }
      }
    }

    // 4. External purge epoch survives directory disappearance from a fresh-install start
    const freshParent = subDir('fresh-purge');
    const freshCacheDir = path.join(freshParent, 'harness-mgr');
    const freshStartMarker = readCacheWipeMarker(freshCacheDir);
    assert.equal(freshStartMarker, null);
    fs.mkdirSync(freshCacheDir, { recursive: true });
    assert.ok(writeCacheWipeMarker(freshCacheDir));
    fs.rmdirSync(freshCacheDir);
    assert.equal(fs.existsSync(freshCacheDir), false);
    assert.equal(
      hasCacheWipeOccurred(freshCacheDir, freshStartMarker),
      true,
      'external wipe epoch must remain visible after empty directory is removed'
    );

    // 5. saveInventoryCache skips committing stale inventory when expectedWipeMarker was invalidated
    const invRoot = subDir('inv-wipe');
    const invDir = path.join(invRoot, 'cfg');
    const invCacheDir = path.join(invRoot, 'cache');
    fs.mkdirSync(invDir, { recursive: true });
    fs.mkdirSync(invCacheDir, { recursive: true });
    const startMarker = readCacheWipeMarker(invDir);
    const wiped = clearLocalCachesAndActivityLog({ configDir: invDir, cacheDir: invCacheDir });
    assert.equal(wiped.ok, true);
    const saveRes = saveInventoryCache(
      { harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0' }] },
      { configDir: invDir, fsOps: null, expectedWipeMarker: startMarker }
    );
    assert.equal(saveRes.ok, false);
    assert.equal(saveRes.reason, 'wiped');
    assert.equal(fs.existsSync(path.join(invDir, 'inventory-cache.json')), false);

    // 6. checkVersions honors a mid-call setConfigOfflineMode(true) switch before an anonymous 401 retry
    //    and reapplying unchanged setConfigOfflineMode(false) preserves an offline per-call policy
    let retryFetchCalls = 0;
    const retryCacheDir = subDir('retry-offline');
    try {
      setConfigOfflineMode(false);
      const offlinePolicy = createConfigOfflinePolicy(true);
      setConfigOfflineMode(false); // unchanged: must NOT invalidate offlinePolicy
      assert.equal(isOfflineMode({ env: {}, configOffline: offlinePolicy }), true);

      const res = await checkVersions({
        config: { ...DEFAULT_CONFIG, offlineMode: false, useGithubToken: true },
        cacheDir: retryCacheDir,
        env: { GITHUB_TOKEN: 'example-retry-offline-token' },
        force: true,
        skipCacheWrite: true,
        harnesses: [
          {
            id: 'opencode',
            name: 'OpenCode',
            installed: true,
            installedVersion: '1.0.0',
            latestSource: { type: 'github', repo: 'example/tool-gh' },
          },
        ],
        fetchFn: async () => {
          retryFetchCalls += 1;
          // Flip config offline mode ON right when the first (401) response returns, before anonymous retry
          setConfigOfflineMode(true);
          return new Response(JSON.stringify({ message: 'Bad credentials' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      assert.equal(res.ok, true);
      assert.equal(retryFetchCalls, 1, 'anonymous 401 retry must NOT call fetchFn after setConfigOfflineMode(true)');
      const row = (res.data?.harnesses || []).find((h) => h.id === 'opencode');
      assert.ok(row, 'expected opencode row in checkVersions result');
      assert.notEqual(row.latestCheckStatus, 'fresh');
    } finally {
      setConfigOfflineMode(false);
    }

    // 7. removeInstallAction blocks npm-based uninstalls offline while keeping filesystem-only removal available
    //    and getDedupeActiveCopyUnsafeReason refuses unattended dedupe when live probe was skipped
    const dedupeRoot = subDir('remove-offline');
    const npmGlobalOffline = await removeInstallAction(
      { type: 'npm-global', pkg: '@example/cli' },
      () => {},
      { offline: true }
    );
    assert.equal(npmGlobalOffline.ok, false);
    assert.equal(npmGlobalOffline.offline, true);

    const npmLocalOffline = await removeInstallAction(
      { type: 'npm-local', pkg: '@example/cli', dir: dedupeRoot },
      () => {},
      { offline: true }
    );
    assert.equal(npmLocalOffline.ok, false);
    assert.equal(npmLocalOffline.offline, true);

    const npmProjOffline = await removeInstallAction(
      { type: 'local-npm-dir', pkg: '@example/cli', dir: dedupeRoot, verifiedWrapper: false },
      () => {},
      { offline: true }
    );
    assert.equal(npmProjOffline.ok, false);
    assert.equal(npmProjOffline.offline, true);
    assert.equal(npmProjOffline.deletedDir, false);

    const localFile = path.join(dedupeRoot, 'stale-shim');
    fs.writeFileSync(localFile, 'shim', 'utf8');
    const unverifiedReason = getDedupeActiveCopyUnsafeReason(
      { id: 'claude', health: 'ok', needsLiveProbe: true },
      { role: 'ACTIVE', source: 'npm global', path: localFile, version: '1.0.0' },
      []
    );
    assert.match(String(unverifiedReason || ''), /live probe/i);

    const fileRemoveOffline = await removeInstallAction(
      { type: 'file', filePath: localFile },
      () => {},
      { offline: true }
    );
    assert.equal(fileRemoveOffline.ok, true, 'filesystem-only file removal must still work in offline mode');
    assert.equal(fs.existsSync(localFile), false);

    // 8. runNativeDoctor is blocked in offline mode
    const nativeDocOffline = await runNativeDoctor(
      { name: 'Claude Code', doctorAction: { cmd: 'claude', args: ['doctor'] } },
      () => {},
      { offline: true }
    );
    assert.equal(nativeDocOffline.ok, false);
    assert.equal(nativeDocOffline.offline, true);

    // 9. fetchWithNetPolicy preserves iterator headers (`new Headers(...).entries()`) under --trace-net
    let seenCustomHeader = null;
    setNetworkTraceWriter(() => {});
    setCliTraceNet(true);
    try {
      await fetchWithNetPolicy(
        'https://registry.npmjs.org/example-pkg',
        { headers: new Headers({ 'x-hm-iter-test': 'preserved' }).entries() },
        {
          env: {},
          offline: false,
          purpose: 'iter-header-test',
          fetchFn: async (_url, reqInit) => {
            const h = new Headers(reqInit?.headers);
            seenCustomHeader = h.get('x-hm-iter-test');
            return new Response('{}', { status: 200 });
          },
        }
      );
      assert.equal(seenCustomHeader, 'preserved', 'iterator headers must survive stripProxyAuthFromInit under --trace-net');
    } finally {
      setCliTraceNet(false);
      setNetworkTraceWriter(null);
    }

    // 10. Intermediate symlink inside registry-cache/ in config.json's symlink chain aborts wipe
    if (process.platform !== 'win32') {
      const chainRoot = subDir('cfg-chain');
      const chainCfgDir = path.join(chainRoot, 'cfg');
      const chainCacheDir = path.join(chainRoot, 'cache');
      const regCacheSub = path.join(chainCacheDir, 'registry-cache');
      fs.mkdirSync(chainCfgDir, { recursive: true });
      fs.mkdirSync(regCacheSub, { recursive: true });
      const realCfgOutside = path.join(chainRoot, 'real-config.json');
      fs.writeFileSync(realCfgOutside, JSON.stringify({ theme: 'dark' }), 'utf8');
      const intermediateLink = path.join(regCacheSub, 'hop.json');
      fs.symlinkSync(realCfgOutside, intermediateLink);
      fs.symlinkSync(intermediateLink, path.join(chainCfgDir, 'config.json'));
      const chainWipe = clearLocalCachesAndActivityLog({ configDir: chainCfgDir, cacheDir: chainCacheDir });
      assert.equal(chainWipe.ok, false, 'wipe must abort when an intermediate config.json symlink lives inside registry-cache/');
      assert.equal(fs.existsSync(intermediateLink), true, 'intermediate symlink must remain intact');
    }

    // 11. recordInstalledVersionCache({ skipUnverified: true }) skips unverified `needsLiveProbe: true` rows
    const verCacheDir = subDir('ver-unverified');
    recordInstalledVersionCache(
      [
        {
          id: 'claude',
          installed: true,
          installedVersion: '2.0.0',
          activePath: '/usr/local/bin/claude',
          binaryMtimeMs: 123456,
          binarySizeBytes: 512,
          needsLiveProbe: true,
        },
      ],
      { cacheDir: verCacheDir, skipUnverified: true }
    );
    const savedVerCache = readVersionCache({ cacheDir: verCacheDir });
    assert.equal(savedVerCache.installedById.claude, undefined, 'unverified offline rows must not populate installedById');

    // 12. checkGhCliAvailabilityAsync strips GH_TOKEN & GITHUB_TOKEN when HM_NO_GITHUB_AUTH=1
    let seenGhChildEnv = null;
    const fakeSpawnGh = (_cmd, _args, spawnOpts) => {
      seenGhChildEnv = spawnOpts?.env || null;
      const listeners = new Map();
      const child = {
        stdout: { on: () => {} },
        stderr: { on: () => {} },
        on: (ev, cb) => {
          listeners.set(ev, cb);
          if (ev === 'close') setImmediate(() => cb(1));
        },
        kill: () => {},
      };
      return child;
    };
    await checkGhCliAvailabilityAsync({
      ghCmd: '/usr/bin/gh',
      env: {
        ...process.env,
        GH_TOKEN: 'example-strip-gh-tok',
        GITHUB_TOKEN: 'example-strip-github-tok',
        HM_NO_GITHUB_AUTH: '1',
      },
      offline: false,
      spawn: fakeSpawnGh,
    });
    assert.ok(seenGhChildEnv, 'expected fakeSpawnGh to receive child env');
    assert.equal(seenGhChildEnv.GH_TOKEN, undefined, 'GH_TOKEN must be stripped when HM_NO_GITHUB_AUTH=1');
    assert.equal(seenGhChildEnv.GITHUB_TOKEN, undefined, 'GITHUB_TOKEN must be stripped when HM_NO_GITHUB_AUTH=1');

    // 13. config.json pointing to activity.jsonl.lock aborts wipe safely
    if (process.platform !== 'win32') {
      const lockLinkRoot = subDir('cfg-act-lock');
      const cfgDir = path.join(lockLinkRoot, 'cfg');
      const cacheDir = path.join(lockLinkRoot, 'cache');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      const actLock = path.join(cfgDir, 'activity.jsonl.lock');
      fs.writeFileSync(actLock, JSON.stringify({ theme: 'dark' }), 'utf8');
      fs.symlinkSync(actLock, path.join(cfgDir, 'config.json'));
      const lockWipe = clearLocalCachesAndActivityLog({ configDir: cfgDir, cacheDir });
      assert.equal(lockWipe.ok, false, 'wipe must abort when config.json points to activity.jsonl.lock');
      assert.equal(fs.existsSync(actLock), true);
    }

    // 14. fetchReleaseNotes preserves cached notes without overwriting when offline mode interrupts a fetch
    const notesDir = subDir('notes-offline-abort');
    const cachedNotesFixture = {
      id: 'claude',
      name: 'Claude Code',
      githubRepo: 'example/claude',
      latestSource: { type: 'github', repo: 'example/claude' },
    };
    const seededNotes = await fetchReleaseNotes(cachedNotesFixture, {
      cacheDir: notesDir,
      force: true,
      env: {},
      offline: false,
      fetchFn: async () =>
        new Response(JSON.stringify({ tag_name: 'v1.5.0', body: 'Initial real notes' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.equal(seededNotes.body, 'Initial real notes');
    try {
      setConfigOfflineMode(false);
      const interrupted = await fetchReleaseNotes(cachedNotesFixture, {
        cacheDir: notesDir,
        force: true,
        env: {},
        fetchFn: async (_url, reqInit) => {
          setConfigOfflineMode(true);
          if (reqInit?.signal?.aborted) throw reqInit.signal.reason || new Error('aborted');
          throw new Error('offline abort');
        },
      });
      assert.equal(interrupted.offline, true);
      assert.equal(interrupted.body, 'Initial real notes', 'cached notes must be preserved on mid-fetch offline abort');
    } finally {
      setConfigOfflineMode(false);
    }
  });
});
