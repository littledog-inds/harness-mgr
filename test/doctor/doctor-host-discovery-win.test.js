import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runDoctorDiagnostics, shouldReadWindowsUserPath } from '../../src/doctor/diagnostics.js';
import { applyPathHygieneFix, planPathHygieneFix } from '../../src/doctor/fixers/path-hygiene.js';
import { agyKeyringPresence } from '../../src/doctor/agy-auth.js';
import { findToolchainInstallerBinary } from '../../src/doctor-fix-toolchain.js';
import { buildSuiteArgs, SUITES, WINDOWS_MATRIX_TIMEOUT_MS } from '../../scripts/hostile-env-run.mjs';
import { createIsolatedSandbox, parseMatrixArgs, runHmSubprocess } from '../../scripts/cli-matrix.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

test('#1062: shouldReadWindowsUserPath skips host PowerShell registry reads when host discovery is disabled or sandboxed', () => {
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: {} }), true);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', platform: 'win32', processEnv: {} }), true);

  for (const val of ['1', 'true', 'TRUE', 'yes', 'Yes']) {
    assert.equal(
      shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { HM_DISABLE_HOST_DISCOVERY: val } }),
      false,
      `HM_DISABLE_HOST_DISCOVERY=${val}`
    );
  }
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { hm_disable_host_discovery: '1' } }),
    false
  );
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { HM_SANDBOX_ROOT: 'C:\\sandbox' } }),
    false
  );
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { hm_sandbox_root: 'C:\\sandbox' } }),
    false
  );

  // Explicit fixture overrides, simulated POSIX on Windows, and non-Windows hosts never invoke PowerShell.
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', pathEnv: 'C:\\bin', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', env: {}, processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', platform: 'linux', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'darwin', platform: 'win32', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'linux', platform: 'win32', processEnv: {} }), false);
});

test('#1062: planPathHygieneFix and applyPathHygieneFix skip host Windows registry reads under HM_DISABLE_HOST_DISCOVERY and HM_SANDBOX_ROOT', async () => {
  const item = {
    kind: 'path-hygiene',
    key: 'path-hygiene:dead',
    title: 'Dead PATH entry',
    hygieneKind: 'dead',
    dirs: ['C:\\MissingDir'],
  };

  for (const env of [
    { HM_DISABLE_HOST_DISCOVERY: '1' },
    { hm_disable_host_discovery: 'true' },
    { HM_SANDBOX_ROOT: 'C:\\sandbox' },
  ]) {
    const planned = await planPathHygieneFix(item, { platform: 'win32', env });
    assert.equal(planned.ok, true);
    assert.equal(planned.status, 'skipped');
    assert.match(planned.reason, /disabled/i);

    const applied = await applyPathHygieneFix({ ...planned, kind: 'path-hygiene' }, { platform: 'win32', env });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'skipped');
    assert.match(applied.message, /disabled/i);
  }

  // An explicit injected winUserPathAdapter still runs for unit-test fixtures even when HM_DISABLE_HOST_DISCOVERY=1.
  let reads = 0;
  const plannedWithMock = await planPathHygieneFix(item, {
    platform: 'win32',
    env: { HM_DISABLE_HOST_DISCOVERY: '1' },
    winUserPathAdapter: {
      async readUserPath() {
        reads++;
        return { value: 'C:\\Tools\\bin;C:\\Tools\\bin', kind: 'ExpandString' };
      },
    },
  });
  assert.equal(reads, 1);
  assert.equal(plannedWithMock.ok, true);
  assert.equal(plannedWithMock.status, 'planned');
});

test('#1062: agyKeyringPresence skips host keyring probes on all platforms when HM_DISABLE_HOST_DISCOVERY is set', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const home = platform === 'win32' ? 'C:\\Users\\example' : '/home/example';
    let calls = 0;
    const res = agyKeyringPresence(home, {
      platform,
      account: () => ({ homedir: home, uid: 1000 }),
      env: { HM_DISABLE_HOST_DISCOVERY: '1' },
      run: () => {
        calls++;
        return { status: 0, stdout: '' };
      },
      systemRoot: () => 'C:\\Windows',
    });
    assert.equal(res, null, platform);
    assert.equal(calls, 0, `${platform}: keyring helper must not spawn`);
  }
});

test('#1062: findToolchainInstallerBinary avoids host system bin fallback when HM_DISABLE_HOST_DISCOVERY is set', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1062-tc-'));
  try {
    const customBin = path.join(tmp, 'bin');
    fs.mkdirSync(customBin, { recursive: true });
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 'fake-installer-1062.cmd' : 'fake-installer-1062';
    const exePath = path.join(customBin, exeName);
    fs.writeFileSync(exePath, isWin ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Still resolves binaries explicitly on PATH inside the sandbox.
    const found = findToolchainInstallerBinary('fake-installer-1062', {
      env: { HM_DISABLE_HOST_DISCOVERY: '1', PATH: customBin },
      homeDir: tmp,
    });
    assert.equal(found?.path, exePath);
    assert.equal(found?.onPath, true);

    // With empty PATH and empty home under HM_DISABLE_HOST_DISCOVERY=1, host system dirs are not probed.
    const hostSystemDirs =
      process.platform === 'darwin'
        ? ['/opt/homebrew/bin', '/usr/local/bin']
        : process.platform === 'linux'
          ? ['/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin']
          : [];
    let hostBinName = null;
    for (const dir of hostSystemDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        // Match SAFE_CMD_RE in src/doctor-fix-toolchain.js (must start with alphanumeric).
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry)) continue;
        try {
          const st = fs.statSync(path.join(dir, entry));
          if (st.isFile() && (st.mode & 0o111) !== 0) {
            hostBinName = entry;
            break;
          }
        } catch {
          // Ignore unreadable entries
        }
      }
      if (hostBinName) break;
    }
    if (hostBinName) {
      assert.ok(
        findToolchainInstallerBinary(hostBinName, { env: { PATH: '' }, homeDir: tmp }),
        `${hostBinName} should be found in host fallback dir when host discovery is allowed`
      );
      assert.equal(
        findToolchainInstallerBinary(hostBinName, { env: { HM_DISABLE_HOST_DISCOVERY: '1', PATH: '' }, homeDir: tmp }),
        null,
        `${hostBinName} must not be found when HM_DISABLE_HOST_DISCOVERY=1`
      );
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#1062: hostile-env-run passes extended CLI matrix timeout on Windows while keeping POSIX args unchanged', () => {
  const winMatrixArgs = buildSuiteArgs('matrix', 'win32');
  assert.deepEqual(winMatrixArgs, ['scripts/cli-matrix.mjs', '--timeout-ms', String(WINDOWS_MATRIX_TIMEOUT_MS)]);
  assert.ok(WINDOWS_MATRIX_TIMEOUT_MS >= 45_000 && WINDOWS_MATRIX_TIMEOUT_MS <= 120_000);

  const parsed = parseMatrixArgs(winMatrixArgs.slice(1));
  assert.equal(parsed.error, null);
  assert.equal(parsed.timeoutMs, WINDOWS_MATRIX_TIMEOUT_MS);

  assert.deepEqual(buildSuiteArgs('matrix', 'linux'), [...SUITES.matrix.args]);
  assert.deepEqual(buildSuiteArgs('matrix', 'darwin'), [...SUITES.matrix.args]);
  assert.deepEqual(buildSuiteArgs('unit', 'win32', {}), [...SUITES.unit.args]);
  assert.deepEqual(buildSuiteArgs('mcp', 'win32'), [...SUITES.mcp.args]);
});

test('#1062: runDoctorDiagnostics with HM_DISABLE_HOST_DISCOVERY=1 skips host system toolchain dirs', () => {
  const prevDisable = process.env.HM_DISABLE_HOST_DISCOVERY;
  const prevPath = process.env.PATH;
  try {
    process.env.HM_DISABLE_HOST_DISCOVERY = '1';
    process.env.PATH = '';
    const diag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [],
      ecosystem: { mcpServers: [], lsps: [], hooks: [], skills: [] },
      utilities: [],
    });
    assert.ok(Array.isArray(diag.items));
    assert.equal(typeof diag.summary?.total, 'number');
    const hostSystemRoots = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/local/go/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      'c:\\program files\\',
      'c:\\program files (x86)\\',
    ];
    for (const it of diag.items) {
      if (it.kind !== 'path' && it.kind !== 'path-pending-restart') continue;
      const p = String(it.addPathDir || it.path || '').toLowerCase();
      for (const root of hostSystemRoots) {
        assert.ok(!p.startsWith(root), `unexpected host system dir leaked into doctor item: ${p}`);
      }
    }
  } finally {
    if (prevDisable === undefined) delete process.env.HM_DISABLE_HOST_DISCOVERY;
    else process.env.HM_DISABLE_HOST_DISCOVERY = prevDisable;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test('#1062: parallel doctor JSON matrix cases complete cleanly without timing out in the isolated sandbox', async () => {
  const sandbox = createIsolatedSandbox();
  try {
    const cases = [
      ['doctor', '--json'],
      ['doctor', '--fix', '--dry-run', '--json'],
      ['doctor', '--fix', '--safe-only', '--dry-run', '--json'],
      ['doctor', '--fix-path', '--dry-run', '--json'],
    ];
    const timeoutMs = process.platform === 'win32' ? WINDOWS_MATRIX_TIMEOUT_MS : 20_000;
    const results = await Promise.all(cases.map((args) => runHmSubprocess(args, sandbox, { timeoutMs })));
    for (let i = 0; i < cases.length; i++) {
      const res = results[i];
      const label = cases[i].join(' ');
      assert.equal(res.timedOut, false, `${label} timed out after ${res.durationMs}ms`);
      assert.equal(res.status, 0, `${label} exited ${res.status}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(typeof parsed, 'object', `${label} returned non-object JSON`);
      assert.notEqual(parsed, null);
    }
  } finally {
    sandbox.cleanup();
  }
});
