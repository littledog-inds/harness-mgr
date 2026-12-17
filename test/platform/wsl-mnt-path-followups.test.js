import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkPathAndToolchains } from '../../src/doctor/toolchains.js';
import { checkHmInstallHygiene, detectWslInteropHm, isHmEntryPath } from '../../src/doctor/installs.js';
import { detectLinuxTerminalEmulator } from '../../src/sessions.js';
import { resolveSelfUpdateBash, resolveSelfUpdateNpm } from '../../src/self-update.js';
import { inspectShebangRuntime } from '../../src/arch.js';
import { parsePathEnvDirs, resolveCommandOnPath } from '../../src/ecosystem/shared.js';
import { resolvePagerCommand } from '../../src/cli/shared.js';
import { scanDesktopApps, selectLinuxDesktopEntry, DESKTOP_CATALOG } from '../../src/desktop.js';
import { resolveWslPathEntry } from '../../src/inventory-cache.js';

const POSIX = { skip: process.platform === 'win32' ? 'POSIX PATH fixtures' : false };
const MNT = '/mnt/c/Windows/System32';
const MNT_RE = /^\/mnt\/[a-z](\/|$)/i;
const tmpDirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-731-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const touches = (log) => log.filter((p) => typeof p === 'string' && MNT_RE.test(p.replace(/\\/g, '/')));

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

/** Record every `/mnt/<drive>` path that the global `fs` sees while `fn` runs. */
async function withGlobalFsSpy(fn) {
  const log = [];
  const names = ['statSync', 'lstatSync', 'existsSync', 'accessSync', 'realpathSync', 'openSync', 'readdirSync'];
  const originals = names.map((n) => fs[n]);
  names.forEach((n, i) => {
    fs[n] = Object.assign((...args) => {
      if (typeof args[0] === 'string') log.push(args[0]);
      return originals[i](...args);
    }, originals[i]);
  });
  try {
    await fn();
  } finally {
    names.forEach((n, i) => {
      fs[n] = originals[i];
    });
  }
  return log;
}

test('#731 doctor toolchains: /mnt PATH dirs are never stat-ed in WSL, still checked elsewhere', POSIX, async () => {
  const native = tmp();
  const pathEnv = [MNT, native].join(':');
  const wslLog = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv, toolchains: ['node'], cwd: native });
  });
  assert.deepEqual(touches(wslLog), []);
  const plainLog = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: false, pathEnv, toolchains: ['node'], cwd: native });
  });
  assert.ok(touches(plainLog).length > 0, 'outside WSL the /mnt dir is stat-ed');
});

test('#731 doctor toolchains: relative and dotted entries that land on /mnt are skipped in WSL', POSIX, async () => {
  const log = await withGlobalFsSpy(async () => {
    checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv: '.:/./mnt/c/bin:/usr/../mnt/d/x', cwd: '/mnt/c/proj', toolchains: [] });
  });
  assert.deepEqual(touches(log), []);
});

test('#731 doctor toolchains: an absolute entry never reads the cwd', POSIX, () => {
  const realCwd = process.cwd;
  process.cwd = () => {
    throw new Error('cwd gone');
  };
  try {
    assert.doesNotThrow(() => checkPathAndToolchains({ platform: 'linux', isWsl: true, pathEnv: '/nonexistent-731', toolchains: [] }));
  } finally {
    process.cwd = realCwd;
  }
});

test('#731 resolveWslPathEntry normalizes absolute entries and reads the cwd only for relative ones', () => {
  assert.equal(resolveWslPathEntry('/./mnt/c/bin'), '/mnt/c/bin');
  assert.equal(resolveWslPathEntry('/usr/../mnt/c/bin/'), '/mnt/c/bin/');
  assert.equal(resolveWslPathEntry('bin', '/srv/p'), '/srv/p/bin');
  assert.equal(resolveWslPathEntry('', '/srv/p'), null);
  const realCwd = process.cwd;
  process.cwd = () => {
    throw new Error('cwd gone');
  };
  try {
    assert.equal(resolveWslPathEntry('/usr/bin'), '/usr/bin');
    assert.equal(resolveWslPathEntry('bin'), null);
  } finally {
    process.cwd = realCwd;
  }
});

test('#731 sessions: terminal emulator lookup never touches /mnt in WSL', POSIX, () => {
  const log = [];
  const r = detectLinuxTerminalEmulator({
    env: { PATH: `${MNT}:/nonexistent-731`, DISPLAY: ':0' },
    fs: spyFs(log),
    isWsl: true,
    cwd: '/srv/p',
  });
  assert.equal(r, null);
  assert.deepEqual(touches(log), []);
  const control = [];
  detectLinuxTerminalEmulator({ env: { PATH: `${MNT}:/nonexistent-731`, DISPLAY: ':0' }, fs: spyFs(control), isWsl: false });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is probed');
});

test('#731 sessions: a dotted /mnt entry is skipped and a relative one is probed as the resolved path', POSIX, () => {
  const log = [];
  detectLinuxTerminalEmulator({ env: { PATH: '/./mnt/c/bin:.', DISPLAY: ':0' }, fs: spyFs(log), isWsl: true, cwd: '/nonexistent-731/p' });
  assert.deepEqual(touches(log), []);
  assert.ok(log.some((p) => p.startsWith('/nonexistent-731/p/')), 'the resolved absolute path is probed');
  assert.ok(log.every((p) => p.startsWith('/')), 'no bare name is probed');
});

test('#731 desktop: a dotted /mnt PATH entry never becomes the launch command', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const res = await scanDesktopApps({
    platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mnt/c/bin/gio'), pathEnv: '/./mnt/c/bin', cliCompanions: false,
  });
  assert.ok(!res.installed[0]?.launchAction?.cmd?.startsWith('/mnt/'), 'the Windows-drive gio is not launched');
});

test('#731 self-update: bash and npm lookups skip /mnt PATH dirs in WSL', POSIX, async () => {
  const log = await withGlobalFsSpy(async () => {
    resolveSelfUpdateBash({ platform: 'linux', env: { PATH: `${MNT}:/nonexistent-731` }, opts: { isWsl: true } });
    resolveSelfUpdateNpm({
      platform: 'linux',
      installDir: '/nonexistent-731/install',
      cwd: '/nonexistent-731/cwd',
      env: { PATH: `${MNT}:/nonexistent-731` },
      opts: { isWsl: true, nodeExecPath: '/nonexistent-731/bin/node', processCwd: '/nonexistent-731/cwd' },
    });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolveSelfUpdateNpm({
      platform: 'linux',
      installDir: '/nonexistent-731/install',
      cwd: '/nonexistent-731/cwd',
      env: { PATH: `${MNT}:/nonexistent-731` },
      opts: { isWsl: false, nodeExecPath: '/nonexistent-731/bin/node', processCwd: '/nonexistent-731/cwd' },
    });
  });
  assert.ok(touches(control).length > 0, 'outside WSL the /mnt dir is probed');
});

test('#731 arch: a match behind a skipped /mnt dir reports the runtime as unknown', POSIX, () => {
  const nativeDir = tmp();
  const script = path.join(nativeDir, 'tool.js');
  fs.writeFileSync(script, '#!/usr/bin/env node\n');
  const nodeBin = path.join(nativeDir, 'node');
  const elf = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(elf);
  elf.writeUInt16LE(0x3e, 18);
  fs.writeFileSync(nodeBin, elf, { mode: 0o755 });
  const base = { platform: 'linux', isWsl: true };
  const behind = inspectShebangRuntime(script, { ...base, pathEnv: `${MNT}:${nativeDir}` });
  assert.equal(behind.runtimePath, null, 'the shell would run the /mnt node first, so the native one is not reported');
  assert.equal(behind.inspected, false);
  const ahead = inspectShebangRuntime(script, { ...base, pathEnv: `${nativeDir}:${MNT}` });
  assert.equal(ahead.runtimePath, nodeBin, 'a /mnt dir after the match changes nothing');
  const notWsl = inspectShebangRuntime(script, { ...base, isWsl: false, pathEnv: `${MNT}:${nativeDir}` });
  assert.equal(notWsl.runtimePath, nodeBin, 'outside WSL the /mnt dir is an ordinary dir');
});

test('#731 isHmEntryPath accepts the hm entry and shims, rejects other scripts', () => {
  assert.equal(isHmEntryPath('/mnt/c/Users/x/AppData/Roaming/npm/node_modules/harness-mgr/bin/hm.js'), true);
  assert.equal(isHmEntryPath('/usr/local/bin/hm'), true);
  assert.equal(isHmEntryPath('/usr/local/bin/harness-mgr'), true);
  assert.equal(isHmEntryPath('/mnt/c/proj/build.js'), false);
  assert.equal(isHmEntryPath('/mnt/c/proj/hm.js'), false);
  assert.equal(isHmEntryPath(''), false);
  assert.equal(isHmEntryPath(undefined), false);
});

test('#731 detectWslInteropHm ignores a library caller script under /mnt', POSIX, () => {
  assert.equal(detectWslInteropHm('/mnt/c/proj/scripts/run-doctor.js', { isWsl: true }), null);
  assert.equal(detectWslInteropHm('/mnt/c/Users/x/npm/hm', { isWsl: true })?.kind, 'hm-wsl-interop');
  const native = tmp();
  const base = { platform: 'linux', isWsl: true, delimiter: ':', pathEnv: native, cwd: native, allowRepoRootFallback: false };
  assert.ok(!checkHmInstallHygiene({ ...base, argv1: '/mnt/c/proj/scripts/run-doctor.js' }).items.some((i) => i.kind === 'hm-wsl-interop'));
});

test('#731 interop hint names the native install that the Windows hm shadows', POSIX, () => {
  const native = tmp();
  fs.writeFileSync(path.join(native, 'hm'), '#!/bin/sh\n', { mode: 0o755 });
  const base = { platform: 'linux', isWsl: true, delimiter: ':', pathEnv: `${MNT}:${native}`, cwd: native, allowRepoRootFallback: false };
  const withNative = checkHmInstallHygiene({ ...base, argv1: '/mnt/c/npm/hm' }).items.find((i) => i.kind === 'hm-wsl-interop');
  assert.ok(withNative.nativeInstall.startsWith(native) || withNative.nativeInstall.includes('hm'));
  assert.match(withNative.detail, /shadows the native hm at /);
  assert.doesNotMatch(withNative.detail, /npm i -g/);

  const empty = tmp();
  const none = checkHmInstallHygiene({ ...base, pathEnv: `${MNT}:${empty}`, cwd: empty, argv1: '/mnt/c/npm/hm' }).items.find((i) => i.kind === 'hm-wsl-interop');
  assert.equal(none.nativeInstall, null);
  assert.match(none.detail, /npm i -g harness-mgr/);
});

test('#731 companion lookup (Zed) honours the isWsl override', POSIX, async () => {
  assert.deepEqual(parsePathEnvDirs(`${MNT}:/usr/bin`, { isWsl: true }), ['/usr/bin']);
  assert.deepEqual(parsePathEnvDirs(`${MNT}:/usr/bin`, { isWsl: false }), [MNT, '/usr/bin']);
  const log = await withGlobalFsSpy(async () => {
    resolveCommandOnPath('zed', { pathEnv: `${MNT}:/nonexistent-731`, isWsl: true });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolveCommandOnPath('zed', { pathEnv: `${MNT}:/nonexistent-731`, isWsl: false });
  });
  assert.ok(touches(control).length > 0);
});

test('#731 selectLinuxDesktopEntry resolves a bare zed exec without touching /mnt in WSL', POSIX, () => {
  const spec = { desktopRe: /(?:^|[-.])zed(?:\.desktop|$)|^zed\b/i };
  const entries = [{ file: 'dev.zed.Zed.desktop', name: 'Zed', execBin: 'zed', desktopEntryPath: '/nonexistent-731/dev.zed.Zed.desktop' }];
  const log = [];
  selectLinuxDesktopEntry('zed-editor', spec, entries, { fs: spyFs(log), pathEnv: `${MNT}:/nonexistent-731`, isWsl: true, noExec: true, home: '/nonexistent-731' });
  assert.deepEqual(touches(log), []);
  const control = [];
  selectLinuxDesktopEntry('zed-editor', spec, entries, { fs: spyFs(control), pathEnv: `${MNT}:/nonexistent-731`, isWsl: false, noExec: true, home: '/nonexistent-731' });
  assert.ok(touches(control).length > 0);
});

test('#731 pager resolver honours the isWsl override', POSIX, async () => {
  const env = { PAGER: 'less', PATH: `${MNT}:/nonexistent-731` };
  const log = await withGlobalFsSpy(async () => {
    resolvePagerCommand(env, { platform: 'linux', isWsl: true, cwd: '/nonexistent-731/c', repoRoot: '/nonexistent-731/r' });
  });
  assert.deepEqual(touches(log), []);
  const control = await withGlobalFsSpy(async () => {
    resolvePagerCommand(env, { platform: 'linux', isWsl: false, cwd: '/nonexistent-731/c', repoRoot: '/nonexistent-731/r' });
  });
  assert.ok(touches(control).length > 0);
});

function ghosttyHome() {
  const home = tmp();
  const apps = path.join(home, 'applications');
  fs.mkdirSync(apps, { recursive: true });
  fs.writeFileSync(path.join(apps, 'com.mitchellh.ghostty.desktop'), '[Desktop Entry]\nType=Application\nName=Ghostty\nExec=ghostty\nTerminal=false\n');
  return { home, apps };
}

function fsWithGio(home, gioPath) {
  const real = fs;
  return {
    ...real,
    constants: real.constants,
    existsSync: (p) => p === gioPath || (p.startsWith(home) && real.existsSync(p)),
    statSync: (p, ...r) => (p === gioPath ? { isFile: () => true, isDirectory: () => false, size: 16 } : real.statSync(p, ...r)),
    accessSync: (p, ...r) => (p === gioPath ? undefined : real.accessSync(p, ...r)),
  };
}

test('#731 WSL launcher: the launch action runs the absolute gio that the scan checked', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const res = await scanDesktopApps({
    platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: `${MNT}:/mock-bin`, cliCompanions: false,
  });
  assert.equal(res.installed[0].launchAction?.cmd, '/mock-bin/gio');
  const off = await scanDesktopApps({
    platform: 'linux', isWsl: false, home, desktopDirs: [apps], catalog: subset,
    fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin', cliCompanions: false,
  });
  assert.equal(off.installed[0].launchAction?.cmd, 'gio', 'outside WSL the bare name stays');
});

test('#731 WSL launcher: process.cwd() is not read when every PATH entry is absolute', POSIX, async () => {
  const { home, apps } = ghosttyHome();
  const subset = DESKTOP_CATALOG.filter((e) => e.id === 'ghostty');
  const realCwd = process.cwd;
  let calls = 0;
  process.cwd = () => {
    calls++;
    return realCwd.call(process);
  };
  try {
    await scanDesktopApps({
      platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
      fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin:/usr/bin', cliCompanions: false,
    });
    assert.equal(calls, 0);
    await scanDesktopApps({
      platform: 'linux', isWsl: true, home, desktopDirs: [apps], catalog: subset,
      fs: fsWithGio(home, '/mock-bin/gio'), pathEnv: '/mock-bin:.', cliCompanions: false,
    });
    assert.ok(calls > 0, 'a relative entry still resolves against the cwd');
  } finally {
    process.cwd = realCwd;
  }
});
