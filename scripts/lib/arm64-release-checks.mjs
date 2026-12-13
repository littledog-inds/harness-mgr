// Validate CLI output on stdin without dumping paths or raw diagnostics on failure.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePathEnvDirs } from '../../src/ecosystem/shared.js';
import { resolveNativeLinuxPackageManager } from '../../src/registry.js';
import { IS_WSL } from '../../src/platform.js';

const stage = process.argv[2];
if (stage === '--wsl' || stage === '--container') {
  assert.ok(process.platform === 'linux' && process.arch === 'arm64', 'Node must run natively on ARM64 Linux');
  const wsl = stage === '--wsl';
  assert.ok(IS_WSL === wsl, 'hm must detect the expected guest');
  const probe = ['/mnt/c/Windows', '/usr/bin', '/mnt/Z/tools', '/mnt/cache'];
  assert.deepEqual(parsePathEnvDirs(probe.join(':')), wsl ? ['/usr/bin', '/mnt/cache'] : probe);
  assert.ok(resolveNativeLinuxPackageManager()?.manager === 'apt', 'expected native apt');
  assert.ok(resolveNativeLinuxPackageManager({ env: { HM_SANDBOX_ROOT: process.env.HOME } }) === null, 'sandbox exposed native apt');
} else {
  let report;
  try {
    report = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    throw new Error('Expected one JSON report');
  }
  switch (stage) {
    case 'status':
    case 'doctor':
      assert.ok(Array.isArray(stage === 'status' ? report.harnesses : report.items), 'unexpected CLI report');
      assert.ok(report.nodeRuntime?.execPath === process.execPath, 'wrong Node path');
      assert.ok(report.nodeRuntime.manager?.id === 'official', 'standalone Node tarball not detected');
      break;
    case 'install':
      assert.ok(report.ok === true && report.id === 'util-gh', 'gh install failed');
      assert.ok(/^apt-get install .* gh$/.test(report.command), 'gh did not use apt-get');
      assert.ok(!report.installedPrerequisites?.length, 'gh pulled in a prerequisite');
      break;
    case 'installed':
    case 'isolated':
      assert.ok(Array.isArray(report.utilities), 'missing utility inventory');
      assert.ok(report.utilities.some((u) => u.id === 'util-gh' && u.installed) === (stage === 'installed'), 'unexpected host gh visibility');
      break;
    default:
      throw new Error('Unknown release check');
  }
}
