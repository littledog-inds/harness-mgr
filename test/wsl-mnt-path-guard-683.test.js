import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkHmInstallHygiene, detectWslInteropHm } from '../src/doctor/installs.js';
import { mayShadowHm } from '../src/cli/dispatch.js';
import { buildSafeHandoffEnv, resolvePosixCommandOutsideCwd } from '../src/safe-env.js';
import { scanDesktopApps } from '../src/desktop.js';
import { resolveMuxBinary } from '../src/mux/detect.js';
import { inspectShebangRuntime } from '../src/arch.js';
import { partitionWslPathDirs } from '../src/inventory-cache.js';

const tmpDirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-683-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});
const MNT = '/mnt/c/Windows/System32';
const touches = (log) => log.filter((p) => typeof p === 'string' && /^\/mnt\/[a-z](\/|$)/i.test(p.replace(/\\/g, '/')));

/** fs wrapper that records every path any probe touches. */
function spyFs(log) {
  return new Proxy(fs, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      const wrapped = (...args) => {
        if (typeof args[0] === 'string') log.push(args[0]);
        return v.apply(target, args);
      };
      return Object.assign(wrapped, v);
    },
  });
}

test('#683 partitionWslPathDirs splits only inside WSL and only for /mnt/<drive>', () => {
  assert.deepEqual(partitionWslPathDirs(['/usr/bin', '/mnt/c/x', '/mnt/z'], { isWsl: true }).interop, ['/mnt/c/x', '/mnt/z']);
  assert.equal(partitionWslPathDirs(['/mnt/c/x'], { isWsl: false }).interop.length, 0);
  assert.equal(partitionWslPathDirs(['/mnt/cc', '/mntx/c'], { isWsl: true }).interop.length, 0);
});

test('#683 doctor install scan ignores /mnt dirs in WSL', () => {
  const native = tmp();
  fs.writeFileSync(path.join(native, 'hm'), '#!/bin/sh\n', { mode: 0o755 });
  const base = {
    platform: 'linux',
    delimiter: path.delimiter,
    pathEnv: [MNT, native].join(path.delimiter),
    cwd: native,
    allowRepoRootFallback: false,
    argv1: null,
  };
  const r = checkHmInstallHygiene({ ...base, isWsl: true });
  assert.ok(r.installs.every((i) => !String(i.execPath).startsWith('/mnt/')));
  assert.equal(r.installs.length, 1);
});

test('#683 mayShadowHm skips /mnt dirs in WSL', () => {
  const existing = new Set(['/usr/local/bin/hm', '/opt/hm/hm', `${MNT}/hm`]);
  const fakeFs = { existsSync: (p) => existing.has(p) };
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'linux', { isWsl: true, fs: fakeFs }), false);
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'linux', { isWsl: false, fs: fakeFs }), true);
  assert.equal(mayShadowHm({ PATH: '/usr/local/bin:/opt/hm' }, 'linux', { isWsl: true, fs: fakeFs }), true);
  assert.equal(mayShadowHm({ PATH: `/usr/local/bin:${MNT}` }, 'win32', { isWsl: true, fs: fakeFs }), true);
});

test('#683 safe-env: /mnt dirs stay reachable but search last in WSL', () => {
  const calls = [];
  const fakeFs = {
    existsSync: (p) => { calls.push(p); return true; },
    statSync: () => ({ isFile: () => true, isDirectory: () => true, mode: 0o755 }),
    accessSync: () => {},
    realpathSync: Object.assign((p) => p, { native: (p) => p }),
    lstatSync: () => ({ isSymbolicLink: () => false, isDirectory: () => true }),
  };
  const opts = { env: { PATH: `${MNT}:/usr/bin` }, platform: 'linux', isWsl: true, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' };
  const hit = resolvePosixCommandOutsideCwd('gh', opts, fakeFs);
  assert.equal(hit, '/usr/bin/gh', 'native dir wins over an earlier /mnt entry');
  const winOnly = resolvePosixCommandOutsideCwd('gh', { ...opts, env: { PATH: MNT } }, fakeFs);
  assert.equal(winOnly, `${MNT}/gh`, 'a Windows-only tool still resolves');

  const env = buildSafeHandoffEnv({ PATH: `${MNT}:/usr/bin:/bin` }, { platform: 'linux', isWsl: true, fs: fakeFs, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' });
  assert.deepEqual(env.PATH.split(':'), ['/usr/bin', '/bin', MNT]);
  const off = buildSafeHandoffEnv({ PATH: `${MNT}:/usr/bin:/bin` }, { platform: 'linux', isWsl: false, fs: fakeFs, cwd: '/nonexistent-cwd', processCwd: '/nonexistent-cwd' });
  assert.deepEqual(off.PATH.split(':'), [MNT, '/usr/bin', '/bin']);
});

test('#683 desktop (linux) never probes /mnt PATH dirs in WSL', async () => {
  const log = [];
  await scanDesktopApps({
    platform: 'linux', isWsl: true, fs: spyFs(log), home: tmp(), desktopDirs: [],
    pathEnv: `${MNT}:/usr/bin`, catalog: [],
  });
  assert.deepEqual(touches(log), []);
  const control = [];
  await scanDesktopApps({ platform: 'linux', isWsl: false, fs: spyFs(control), home: tmp(), desktopDirs: [], pathEnv: `${MNT}:/usr/bin`, catalog: [] });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is still probed');
});

test('#683 arch runtime lookup never opens /mnt binaries in WSL', () => {
  const dir = tmp();
  const script = path.join(dir, 'tool.js');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const log = [];
  inspectShebangRuntime(script, { platform: 'linux', isWsl: true, fs: spyFs(log), pathEnv: `${MNT}:/nonexistent-683` });
  assert.deepEqual(touches(log), []);
  const log2 = [];
  inspectShebangRuntime(script, { platform: 'linux', isWsl: false, fs: spyFs(log2), pathEnv: `${MNT}:/nonexistent-683` });
  assert.ok(touches(log2).length > 0, 'outside WSL the /mnt dir is still probed');
});

test('#683 mux detection never resolves a /mnt binary in WSL', () => {
  const log = [];
  const r = resolveMuxBinary('tmux', { platform: 'linux', isWsl: true, fs: spyFs(log), env: { PATH: `${MNT}:/nonexistent-683` }, cwd: tmp() });
  assert.equal(r, null);
  assert.deepEqual(touches(log), []);
});

test('#683 detectWslInteropHm: only in WSL and only for /mnt/<drive> paths', () => {
  const item = detectWslInteropHm('/mnt/c/Users/someone/AppData/Roaming/npm/hm', { isWsl: true });
  assert.equal(item.kind, 'hm-wsl-interop');
  assert.equal(item.severity, 'info');
  assert.match(item.detail, /npm i -g harness-mgr/);
  assert.ok(!item.detail.includes('someone'));
  assert.equal(detectWslInteropHm('/mnt/c/Users/someone/hm', { isWsl: false }), null);
  assert.equal(detectWslInteropHm('/usr/local/bin/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/cc/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/c/../usr/bin/hm', { isWsl: true }), null);
  assert.equal(detectWslInteropHm(undefined, { isWsl: true }), null);
});

test('#683 checkHmInstallHygiene emits the interop item from argv1 only', () => {
  const native = tmp();
  const base = { platform: 'linux', isWsl: true, delimiter: path.delimiter, pathEnv: native, cwd: native, allowRepoRootFallback: false };
  assert.ok(checkHmInstallHygiene({ ...base, argv1: '/mnt/d/tools/npm/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base, argv1: '/usr/bin/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base }).items.some((i) => i.kind === 'hm-wsl-interop'));
  assert.ok(!checkHmInstallHygiene({ ...base, isWsl: false, argv1: '/mnt/d/tools/npm/hm' }).items.some((i) => i.kind === 'hm-wsl-interop'));
});

test('#683 audit: no scanner module keeps its own /mnt regex or reads PATH unfiltered', () => {
  const src = fs.readFileSync(new URL('../src/mux/detect.js', import.meta.url), 'utf8');
  assert.ok(!/WSL_WINDOWS_MOUNT_RE/.test(src), 'mux/detect uses the shared isWslInteropDir');
  for (const f of ['desktop/probe-linux.js', 'arch.js', 'ecosystem/shared.js', 'self-update/subprocess-env.js', 'doctor/toolchains.js', 'doctor/installs.js', 'mux/detect.js', 'cli/dispatch.js', 'cli/shared.js', 'safe-env.js']) {
    const text = fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    assert.match(text, /isWslInteropDir|partitionWslPathDirs|nativePathEntry|getPosixCommandPathDirs/, `${f} routes PATH through the shared WSL filter`);
  }
});

test('#683 buildSafeHandoffEnv reorders WSL entries without rewriting them', () => {
  const quoted = '/opt/tools"';
  const fakeFs = { statSync: () => ({ isDirectory: () => true }), realpathSync: (p) => p };
  const env = buildSafeHandoffEnv(
    { PATH: `${MNT}:${quoted}` },
    { platform: 'linux', isWsl: true, fs: fakeFs, cwd: '/srv/project', processCwd: '/srv/project' }
  );
  assert.equal(env.PATH, `${quoted}:${MNT}`);
});

test('#683 relative PATH entries under /mnt are never probed', () => {
  const probed = [];
  const fakeFs = { existsSync: (p) => probed.push(p) > 0 };
  assert.equal(mayShadowHm({ PATH: '.:bin:' }, 'linux', { isWsl: true, fs: fakeFs, cwd: '/mnt/c/project' }), false);
  assert.deepEqual(probed, []);
});

test('#683 command lookup searches literal PATH entries, not quote-stripped ones', () => {
  const probed = [];
  const fakeFs = {
    statSync: (p) => (probed.push(p), { isDirectory: () => true, isFile: () => false }),
    realpathSync: (p) => p,
  };
  resolvePosixCommandOutsideCwd('gh', { env: { PATH: '/opt/tools"' }, isWsl: false, cwd: '/srv/p', processCwd: '/srv/p' }, fakeFs);
  assert.ok(probed.includes('/opt/tools"'));
  assert.ok(!probed.includes('/opt/tools'));
});

test('#683 WSL desktop launcher runs the absolute helper the scan checked', async () => {
  const probed = [];
  const fakeFs = {
    ...fs,
    existsSync: (p) => (probed.push(p), p === '/srv/p/gio'),
    statSync: () => ({ isFile: () => true, isDirectory: () => false }),
    accessSync: () => {},
    readdirSync: () => [],
  };
  await scanDesktopApps({ platform: 'linux', isWsl: true, pathEnv: `${MNT}:.`, cwd: '/srv/p', fs: fakeFs, catalog: [] });
  assert.ok(probed.includes('/srv/p/gio'));
  assert.ok(!probed.includes('gio'));
  assert.deepEqual(touches(probed), []);
});
