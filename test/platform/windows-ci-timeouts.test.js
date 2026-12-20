// #1241: Regression tests for Windows CI shard timeout hardening (run 50153170737).
// Covers PowerShell probe timeout headroom/override, headless/soak startup budgets exceeding
// the Windows owner-chain PowerShell timeout, Windows CI shard concurrency capping, and
// upstream-harness-acceptance npm retry/log isolation.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveOwnedHeadlessReadyTimeoutMs, resolveRemoteCliTimeoutMs } from '../../scripts/smoke-remote.mjs';
import { resolveHeadlessReadyTimeoutMs } from '../../src/remote/headless.js';
import { resolveFirstFrameTimeoutMs } from '../../src/remote/soak-session.js';
import { runTrustedPowerShell, TRUSTED_POWERSHELL_TIMEOUT_MS } from '../../src/remote/win-security.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('#1241 runTrustedPowerShell uses >=45s default timeout, honors explicit timeoutMs, and fails closed on ETIMEDOUT', () => {
  assert.ok(
    TRUSTED_POWERSHELL_TIMEOUT_MS >= 45_000,
    `Expected TRUSTED_POWERSHELL_TIMEOUT_MS >= 45000, got ${TRUSTED_POWERSHELL_TIMEOUT_MS}`
  );

  const recorded = [];
  const fakeSpawn = (exe, args, options) => {
    recorded.push({ exe, args, options });
    return { status: 0, stdout: 'ok=1\r\n', stderr: '' };
  };
  const rootFn = () => 'C:\\Windows';

  // Default timeout
  const outDefault = runTrustedPowerShell('Write-Output ok=1', {
    spawnSync: fakeSpawn,
    resolveSystemRoot: rootFn,
  });
  assert.equal(outDefault.get('ok'), '1');
  assert.equal(recorded[0].options.shell, false);
  assert.equal(recorded[0].options.windowsHide, true);
  assert.equal(recorded[0].options.timeout, TRUSTED_POWERSHELL_TIMEOUT_MS);

  // Explicit positive timeoutMs is floored and forwarded
  runTrustedPowerShell('Write-Output ok=1', {
    spawnSync: fakeSpawn,
    resolveSystemRoot: rootFn,
    timeoutMs: 52_500.9,
  });
  assert.equal(recorded[1].options.timeout, 52_500);

  // Invalid or sub-millisecond timeoutMs falls back safely to TRUSTED_POWERSHELL_TIMEOUT_MS (never 0)
  for (const bad of [0, 0.5, 0.99, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const before = recorded.length;
    runTrustedPowerShell('Write-Output ok=1', {
      spawnSync: fakeSpawn,
      resolveSystemRoot: rootFn,
      timeoutMs: bad,
    });
    assert.equal(recorded[before].options.timeout, TRUSTED_POWERSHELL_TIMEOUT_MS, `bad timeoutMs=${bad}`);
  }

  // Timeout error still fails closed with actionable message
  const timedOutSpawn = () => ({
    status: null,
    stdout: '',
    stderr: '',
    error: Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }),
  });
  assert.throws(
    () => runTrustedPowerShell('Write-Output ok=1', { spawnSync: timedOutSpawn, resolveSystemRoot: rootFn }),
    /Windows identity check failed: spawnSync powershell\.exe ETIMEDOUT/
  );
});

test('#1241 headless and soak-session readiness budgets exceed Windows PowerShell owner-chain timeout', () => {
  const winHeadlessDefault = resolveHeadlessReadyTimeoutMs(undefined, 'win32');
  const winSoakFirstFrame = resolveFirstFrameTimeoutMs('win32');

  assert.ok(
    winHeadlessDefault > TRUSTED_POWERSHELL_TIMEOUT_MS,
    `Windows headless default (${winHeadlessDefault}ms) must exceed TRUSTED_POWERSHELL_TIMEOUT_MS (${TRUSTED_POWERSHELL_TIMEOUT_MS}ms)`
  );
  assert.ok(
    winSoakFirstFrame > TRUSTED_POWERSHELL_TIMEOUT_MS,
    `Windows soak first-frame timeout (${winSoakFirstFrame}ms) must exceed TRUSTED_POWERSHELL_TIMEOUT_MS (${TRUSTED_POWERSHELL_TIMEOUT_MS}ms)`
  );
  // Ensure resolveHeadlessReadyTimeoutMs does not clamp Windows soak timeout back down to 30s.
  assert.equal(resolveHeadlessReadyTimeoutMs(winSoakFirstFrame, 'win32'), winSoakFirstFrame);

  // POSIX platforms (Linux/WSL, macOS) keep lean defaults while honoring explicit bounds.
  for (const plat of ['linux', 'darwin']) {
    assert.equal(resolveHeadlessReadyTimeoutMs(undefined, plat), 10_000, `${plat} default`);
    assert.equal(resolveFirstFrameTimeoutMs(plat), 20_000, `${plat} soak default`);
    assert.equal(resolveHeadlessReadyTimeoutMs(20_000, plat), 20_000, `${plat} explicit 20s`);
    assert.equal(resolveHeadlessReadyTimeoutMs(500, plat), 1_000, `${plat} min clamp`);
    assert.equal(resolveHeadlessReadyTimeoutMs(120_000, plat), 90_000, `${plat} max clamp`);
    assert.equal(resolveHeadlessReadyTimeoutMs(0, plat), 10_000, `${plat} zero fallback`);
    assert.equal(resolveHeadlessReadyTimeoutMs(-1, plat), 10_000, `${plat} negative fallback`);
    assert.equal(resolveHeadlessReadyTimeoutMs(Number.NaN, plat), 10_000, `${plat} NaN fallback`);
  }
});

test('#1313 fleet and smoke servers allow the Windows owner check to finish before startup times out', () => {
  const windows = resolveOwnedHeadlessReadyTimeoutMs('win32');
  assert.equal(windows, resolveHeadlessReadyTimeoutMs(undefined, 'win32'));
  assert.ok(windows > TRUSTED_POWERSHELL_TIMEOUT_MS);
  for (const platform of ['linux', 'darwin']) {
    assert.equal(resolveOwnedHeadlessReadyTimeoutMs(platform), 15_000);
  }
});

test('#1287 smoke CLI allows the Windows owner check only for session files', () => {
  const target = ['--session', 'session-123.json'];
  assert.ok(resolveRemoteCliTimeoutMs(target, 'win32') > TRUSTED_POWERSHELL_TIMEOUT_MS);
  for (const platform of ['linux', 'darwin']) {
    assert.equal(resolveRemoteCliTimeoutMs(target, platform), 30_000);
  }
  assert.equal(resolveRemoteCliTimeoutMs(['--url', 'http://localhost'], 'win32'), 30_000);
});

test('#1241 Windows CI shards cap worker concurrency to avoid CPU/Defender timeout storms', () => {
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  const start = ciYml.indexOf('\n  test-windows:\n');
  assert.notEqual(start, -1, 'ci.yml must define test-windows');
  const next = ciYml.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  const block = next === -1 ? ciYml.slice(start) : ciYml.slice(start, start + 1 + next);

  const match = /run:\s+node --test --test-shard=\$\{\{ matrix\.shard \}\}\/4 --test-concurrency=(\d+)/.exec(block);
  assert.ok(match, 'test-windows must cap --test-concurrency alongside --test-shard');
  const concurrency = Number.parseInt(match[1], 10);
  assert.ok(concurrency >= 1 && concurrency <= 2, `Expected Windows shard concurrency in 1..2, got ${concurrency}`);
});

test('#1241 upstream-harness-acceptance isolates npm logs and bounds offline-only npm fetch retries', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'upstream-harness-acceptance.mjs'), 'utf8');
  assert.match(src, /npm_config_logs_dir:\s*path\.join\(d\.npmCache,\s*'_logs'\)/);
  const baseBlock = src.slice(src.indexOf('const base = {'), src.indexOf('const hm = {'));
  assert.doesNotMatch(baseBlock, /npm_config_fetch_retries/, 'live registry installs on sb.env.base must keep default retries');
  const hmRegistryAssign = src.slice(src.indexOf('Object.assign(sb.env.hm,'));
  assert.match(hmRegistryAssign, /npm_config_fetch_retries:\s*'1'/);
  assert.match(hmRegistryAssign, /npm_config_fetch_retry_mintimeout:\s*'100'/);
  assert.match(hmRegistryAssign, /npm_config_fetch_retry_maxtimeout:\s*'1000'/);
});

test('#1241 soak initial ping and CLI remote spawn honor the Windows readiness timeout', () => {
  const soakSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'remote', 'soak-session.js'), 'utf8');
  assert.match(soakSrc, /callRemote\(target,\s*'ping',\s*\{\},\s*\{\s*timeoutMs:\s*FIRST_FRAME_TIMEOUT_MS,\s*signal\s*\}\)/);
  const cliRemoteSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'remote.js'), 'utf8');
  assert.match(cliRemoteSrc, /process\.platform === 'win32' \? resolveHeadlessReadyTimeoutMs\(undefined\) : 12_000/);
});
