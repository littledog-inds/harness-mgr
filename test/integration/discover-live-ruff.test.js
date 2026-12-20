import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  createItemSandbox, exerciseCatalogItem, findHostExecutable, neededToolchainsForItem, prepareSandboxUv, removeSandbox,
} from '../../scripts/discover-live-install-qa.mjs';
import { classifyExecutionMode, loadDiscoverCatalogForPlatform } from '../../scripts/lib/discover-live-core.mjs';

const ruff = (platform = process.platform, isWsl = false) =>
  loadDiscoverCatalogForPlatform({ platform, isWsl }).find((item) => item.id === 'lsp-ruff');
const opts = {
  platform: process.platform, platformLabel: process.platform, hostEnv: { PATH: '' },
  timeoutMs: 12000, dryRun: false, keep: false, secrets: [], rootParent: null,
  findExec: (name) => name === (process.platform === 'win32' ? 'python' : 'python3') ? process.execPath : null,
};
const success = (json) => ({ code: 0, stdout: JSON.stringify(json), stderr: '', timedOut: false, json });

function installWheel(args, subdir, name) {
  const dir = path.join(args[args.indexOf('--target') + 1], subdir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), '', { mode: 0o700 });
  return dir;
}

test('#1386 Ruff uses a private pinned uv wheel when the host has no uv bridge', async (t) => {
  for (const [platform, isWsl, subdir] of [
    ['darwin', false, 'bin'], ['linux', false, 'bin'], ['linux', true, 'bin'],
    ['win32', false, 'Scripts'], ['win32', false, 'bin'],
  ]) {
    const item = ruff(platform, isWsl);
    const modeInfo = classifyExecutionMode(item, platform, { isWsl });
    assert.equal(modeInfo.mode, 'live-install');
    assert.equal(modeInfo.installMethod, 'uv tool install ruff');
    assert.deepEqual(neededToolchainsForItem(item, modeInfo), ['uv']);
    // Keep filesystem operations native while checking each target's executable and PATH rules.
    const sb = createItemSandbox({ item, modeInfo, hostEnv: { PATH: '', PIP_INDEX_URL: 'private-index' } });
    t.after(() => removeSandbox(sb.root));
    const win = platform === 'win32';
    const originalPath = sb.env.PATH;
    let bin;
    const error = await prepareSandboxUv(sb, {
      ...opts, platform,
      findExec(name, lookup) {
        assert.equal(name, win ? 'python' : 'python3');
        assert.equal(lookup.exeOnly, true);
        return process.execPath;
      },
      async runCmd(cmd, args, { env, cwd, timeoutMs }) {
        assert.equal(cmd, process.execPath);
        assert.deepEqual(args.slice(0, 4), ['-I', '-m', 'pip', '--isolated']);
        for (const flag of ['--require-hashes', '--only-binary=:all:', '--no-deps', '--no-input', '--no-cache-dir']) {
          assert.ok(args.includes(flag), flag);
        }
        assert.equal(args[args.indexOf('-r') + 1], path.resolve('.github/tools/requirements-uv.txt'));
        assert.equal(args[args.indexOf('--target') + 1], path.join(sb.root, 'uv-bootstrap'));
        assert.equal(cwd, sb.layout.work);
        assert.equal(env.PIP_INDEX_URL, undefined);
        assert.equal(env.PIP_CONFIG_FILE, win ? 'nul' : '/dev/null');
        assert.equal(timeoutMs, opts.timeoutMs);
        bin = installWheel(args, subdir, win ? 'uv.exe' : 'uv');
        return success(null);
      },
    });
    assert.equal(error, null);
    assert.equal(sb.env.PATH, bin + (win ? ';' : ':') + originalPath);
    assert.equal(sb.env.PIP_CONFIG_FILE, undefined);
  }
});

test('#1386 direct Python spawn skips earlier batch shims on Windows', { skip: process.platform !== 'win32' }, async (t) => {
  const item = ruff();
  const sb = createItemSandbox({ item, modeInfo: classifyExecutionMode(item), hostEnv: opts.hostEnv });
  t.after(() => removeSandbox(sb.root));
  const { work, tmp } = sb.layout;
  const hostEnv = { Path: work + ';' + tmp };
  for (const ext of ['cmd', 'bat']) fs.writeFileSync(path.join(work, 'python.' + ext), '');
  assert.equal(findHostExecutable('python', { hostEnv, exeOnly: true }), null);
  const python = path.join(tmp, 'python.exe');
  fs.writeFileSync(python, '');
  assert.equal(findHostExecutable('python', { hostEnv }), path.join(work, 'python.cmd'));
  assert.equal(findHostExecutable('python', { hostEnv, exeOnly: true }), python);
});

test('#1386 live QA installs Ruff and still checks discovery and the actual sandbox binary', async () => {
  for (const missing of [null, 'binary', 'discovery']) {
    const calls = [];
    let root;
    const result = await exerciseCatalogItem(ruff(), {
      ...opts,
      async runCmd(cmd, args, { env }) {
        root = env.HM_SANDBOX_ROOT;
        const win = process.platform === 'win32';
        if (args.includes('pip')) {
          calls.push('pip');
          installWheel(args, win ? 'Scripts' : 'bin', win ? 'uv.exe' : 'uv');
          return success(null);
        }
        calls.push(args[1]);
        assert.equal(cmd, process.execPath);
        assert.equal(env.PATH.split(path.delimiter)[0], path.join(root, 'uv-bootstrap', win ? 'Scripts' : 'bin'));
        if (args[1] === 'install') {
          assert.deepEqual(args.slice(2), ['lsp-ruff', '--yes', '--json']);
          if (missing !== 'binary') fs.writeFileSync(path.join(env.UV_TOOL_BIN_DIR, win ? 'ruff.exe' : 'ruff'), '', { mode: 0o700 });
          return success({ ok: true, version: '0.17.8' });
        }
        return success(args[1] === 'discover' ? [{ id: 'lsp-ruff', alreadyInstalled: missing !== 'discovery' }] : {});
      },
    });
    assert.deepEqual(calls, ['pip', 'install', 'status', 'discover']);
    assert.equal(result.status, missing ? 'failed' : 'passed');
    assert.equal(result.checks.binaryReachable, missing !== 'binary');
    assert.equal(result.checks.discoverInstalled, missing !== 'discovery');
    assert.equal(fs.existsSync(root), false);
  }
});

test('#1386 missing Python, failed pip, timeout or absent executable stop before hm without leaking diagnostics', async () => {
  for (const failure of ['python', 'exit', 'timeout', 'absent']) {
    let calls = 0;
    const result = await exerciseCatalogItem(ruff(), {
      ...opts, findExec: failure === 'python' ? () => null : opts.findExec,
      async runCmd(_cmd, args) {
        calls++;
        assert.ok(args.includes('pip'));
        return { ...success(null), code: failure === 'exit' ? 1 : 0, timedOut: failure === 'timeout', stderr: 'private-index' };
      },
    });
    assert.equal(calls, failure === 'python' ? 0 : 1);
    assert.equal(result.status, 'failed');
    assert.equal(result.failure.failureClass, 'missing_prerequisite');
    assert.doesNotMatch(JSON.stringify(result), /private-index|hm install timed out|did not detect/);
  }
});

test('#1386 reject a non-executable uv or a scripts directory outside the sandbox', { skip: process.platform === 'win32' }, async (t) => {
  const item = ruff();
  const modeInfo = classifyExecutionMode(item);
  const other = createItemSandbox({ item, modeInfo, hostEnv: opts.hostEnv });
  t.after(() => removeSandbox(other.root));
  fs.writeFileSync(path.join(other.layout.toolchainsBin, 'uv'), '', { mode: 0o700 });
  for (const link of [true, false]) {
    const sb = createItemSandbox({ item, modeInfo, hostEnv: opts.hostEnv });
    t.after(() => removeSandbox(sb.root));
    const originalPath = sb.env.PATH;
    const error = await prepareSandboxUv(sb, {
      ...opts,
      async runCmd(_cmd, args) {
        const target = args[args.indexOf('--target') + 1];
        const bin = path.join(target, 'bin');
        fs.mkdirSync(target);
        if (link) fs.symlinkSync(other.layout.toolchainsBin, bin);
        else {
          fs.mkdirSync(bin);
          fs.writeFileSync(path.join(bin, 'uv'), '', { mode: 0o600 });
        }
        return success(null);
      },
    });
    assert.match(error, /usable sandbox uv/);
    assert.equal(sb.env.PATH, originalPath);
  }
});

test('#1386 dry runs and bridged uv skip pip', async (t) => {
  const item = ruff();
  const sb = createItemSandbox({ item, modeInfo: classifyExecutionMode(item), resolveToolchain: () => process.execPath });
  t.after(() => removeSandbox(sb.root));
  const findExec = () => assert.fail('unexpected Python lookup');
  assert.equal(await prepareSandboxUv(sb, { ...opts, findExec }), null);
  const result = await exerciseCatalogItem(item, {
    ...opts, dryRun: true, findExec,
    async runCmd(_cmd, args) {
      assert.ok(args.includes('--dry-run'));
      return success({ ok: true, dryRun: true, id: item.id, command: 'uv tool install ruff' });
    },
  });
  assert.equal(result.status, 'dry-run');
});
