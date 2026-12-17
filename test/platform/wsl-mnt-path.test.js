import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectShebangRuntime } from '../../src/arch.js';
import { checkHmInstallHygiene } from '../../src/doctor/installs.js';
import { checkPathAndToolchains } from '../../src/doctor/toolchains.js';
import { parsePathEnvDirs } from '../../src/ecosystem/shared.js';
import { nativePathEntry } from '../../src/inventory-cache.js';
import { resolveSelfUpdateBash, runSelfUpdate } from '../../src/self-update.js';

const posix = { skip: process.platform === 'win32' };
const mount = '/./mnt/c/bin';
const wsl = { platform: 'linux', isWsl: true };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-803-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('WSL normalizes mount aliases and only needs cwd for relative entries', (t) => {
  t.mock.method(process, 'cwd', () => { throw new Error('cwd removed'); });
  for (const entry of [mount, '/usr/../mnt/D', '//mnt/e//bin/', '../mnt/z']) {
    assert.equal(nativePathEntry(entry, true, '/work'), null);
    assert.equal(nativePathEntry(entry, false), entry);
  }
  assert.equal(nativePathEntry('bin', true), null);
  assert.equal(nativePathEntry('bin', true, '/work'), '/work/bin');
  assert.equal(nativePathEntry('/./mnt/data', true), '/mnt/data');
  assert.equal(nativePathEntry('/mnt/c/../../bin', true), '/bin');
});

test('ecosystem PATH parsing filters dotted mounts and deduplicates resolved native entries', posix, () => {
  const entries = [`"${mount}"`, '/usr/../mnt/D', './bin', '/tools/bin', '/mnt/cc'];
  assert.deepEqual(parsePathEnvDirs(entries.join(':'), { ...wsl, cwd: '/tools' }), ['/tools/bin', '/mnt/cc']);
  assert.deepEqual(parsePathEnvDirs(mount, { isWsl: false }), [mount]);
});

test('Windows PATH parsing keeps drive paths and uses the Windows delimiter', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(parsePathEnvDirs('C:\\tools;D:\\bin', { isWsl: true }), ['C:\\tools', 'D:\\bin']);
});

test('runtime lookup skips mount aliases only for WSL', (t) => {
  const script = path.join(tempDir(t), 'tool');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const opened = [];
  const fsOps = {
    ...fs,
    openSync(p, flags) {
      if (p === script) return fs.openSync(p, flags);
      opened.push(p);
      throw Object.assign(new Error('test binary absent'), { code: 'ENOENT' });
    },
  };
  const probe = (platform, isWsl) => {
    opened.length = 0;
    inspectShebangRuntime(script, { platform, isWsl, fs: fsOps, pathDirs: [mount, '/mnt/cc'] });
    return [...opened];
  };
  assert.deepEqual(probe('linux', true), ['/mnt/cc/node']);
  for (const platform of ['darwin', 'linux']) {
    assert.deepEqual(probe(platform, false), ['/mnt/c/bin/node', '/mnt/cc/node']);
  }
});

test('Doctor probes the resolved WSL directory for both the directory and its executable', posix, (t) => {
  const cwd = tempDir(t);
  const dir = path.join(cwd, 'tools');
  const tool = path.join(dir, 'sample-tool');
  fs.mkdirSync(dir);
  fs.writeFileSync(tool, '', { mode: 0o755 });
  const result = checkPathAndToolchains({
    ...wsl, cwd, pathEnv: `tools:${mount}:./tools:missing`, toolchains: ['sample-tool'],
  });
  assert.deepEqual(result.pathHygiene.validDirs, [dir]);
  assert.deepEqual(result.pathHygiene.deadDirs, ['missing']);
  assert.deepEqual(result.pathHygiene.duplicates, ['./tools']);
  assert.equal(result.toolchains[0].path, tool);
});

test('Doctor skips stale wrappers and Windows-backed targets when suggesting a native install', posix, (t) => {
  const root = tempDir(t);
  const dirs = ['stale', 'mounted', 'native'].map((name) => path.join(root, name));
  for (const dir of dirs) fs.mkdirSync(dir);
  const [stale, mounted, native] = dirs.map((dir) => path.join(dir, 'hm'));
  fs.writeFileSync(stale, `#!/bin/sh\nexec node "${root}/missing" "$@"\n`, { mode: 0o755 });
  const target = path.join(root, 'target');
  fs.writeFileSync(target, '', { mode: 0o755 });
  fs.writeFileSync(mounted, `#!/bin/sh\nexec node "${target}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(native, '#!/bin/sh\n', { mode: 0o755 });
  const real = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (p) => p === target ? '/mnt/C/target' : real(p));
  const scan = (paths) => checkHmInstallHygiene({ ...wsl, argv1: '/mnt/c/bin/hm', validDirs: paths, cwd: root });
  const item = (scanResult) => scanResult.items.find((i) => i.kind === 'hm-wsl-interop');
  const result = scan(dirs);
  assert.equal(result.installs[0].stale, true);
  assert.equal(result.installs[1].stale, false);
  assert.equal(result.installs[1].entryPath, '/mnt/C/target');
  assert.equal(item(result).nativeInstall, native);
  assert.ok(item(result).detail.includes(native));
  assert.equal(item(scan(dirs.slice(0, 2))).nativeInstall, null);
});

test('bash PATH fallback probes the native candidate after both system candidates are absent', posix, (t) => {
  const probed = [];
  t.mock.method(fs, 'statSync', (p) => {
    probed.push(p);
    if (p === '/bin/bash' || p === '/usr/bin/bash') throw new Error('missing');
    return { isFile: () => true, mode: 0o755 };
  });
  const find = (isWsl) => resolveSelfUpdateBash({
    platform: 'linux', env: { PATH: `${mount}:/mnt/shared` }, opts: { isWsl },
  });
  assert.equal(find(true), '/mnt/shared/bash');
  assert.deepEqual(probed, ['/bin/bash', '/usr/bin/bash', '/mnt/shared/bash']);
  assert.equal(find(false), '/mnt/c/bin/bash');
});

test('npm self-update filters PATH and the Node directory before filesystem probes or child commands', posix, async (t) => {
  const root = tempDir(t);
  const globalRoot = path.join(root, 'lib', 'node_modules');
  const installDir = path.join(globalRoot, 'harness-mgr');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(installDir, { recursive: true });
  fs.mkdirSync(bin);
  const writeVersion = (version) => fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version }));
  writeVersion('1.0.0');
  const npm = path.join(bin, 'npm');
  fs.writeFileSync(npm, '', { mode: 0o755 });
  const mountProbes = [];
  for (const method of ['realpathSync', 'statSync']) {
    const original = fs[method];
    const spy = t.mock.method(fs, method, (p, ...args) => {
      if (typeof p === 'string' && /^\/mnt\/[a-z](?:\/|$)/i.test(path.posix.normalize(p))) {
        mountProbes.push([method, p]);
        throw new Error('unexpected mount probe');
      }
      return original(p, ...args);
    });
    if (method === 'realpathSync') spy.native = original.native;
  }
  const commands = [];
  const result = await runSelfUpdate(() => {}, {
    ...wsl, installDir, expectedVersion: '1.1.0', processCwd: path.join(root, 'work'),
    nodeExecPath: '/usr/../mnt/D/node', env: { PATH: `${mount}:/mnt/E:${bin}/.:${bin}:.` },
    execCapture: async (cmd, args, opts) => {
      commands.push([cmd, args[0], opts.env.PATH]);
      return { code: 0, stdout: globalRoot, stderr: '' };
    },
    runCommand: async (cmd, args, opts) => {
      commands.push([cmd, args[0], opts.env.PATH]);
      writeVersion('1.1.0');
      return { ok: true, code: 0 };
    },
  });
  assert.deepEqual(mountProbes, []);
  assert.equal(result.updated, true, result.error);
  assert.deepEqual(commands, [[npm, 'root', bin], [npm, 'install', bin]]);
});
