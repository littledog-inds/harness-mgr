import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  clearWindowsCoordParentCache,
  hasFreshWindowsCoordParentCache,
  isWindowsCoordParentSyncBlocked,
  runAllowingSyncWindowsCoordParent,
  runWithActiveWindowsCoordParent,
  runWithoutSyncWindowsCoordParent,
  warmWindowsCoordParentAsync,
  WINDOWS_COORD_PARENT_CACHE_TTL_MS,
  windowsCoordParent,
} from '../../src/windows-coord-parent.js';
import { createWindowsCoordVerifier, getDefaultWindowsCoordVerifier } from '../../src/windows-coord-helper.js';
import { InventoryController } from '../../src/tui/inventory-controller.js';
import { RefreshController } from '../../src/tui/refresh-controller.js';
import {
  createPersistentPowerShellClient,
  encodeCoordProbeLine,
  parseCoordProbeResponse,
} from '../../src/windows-coord-helper-worker.js';
import { getCacheWipeLockPath, withCacheWipeLock, withCacheWipeLockAsync } from '../../src/fs-safe.js';
import { runTrustedPowerShellAsync, TRUSTED_POWERSHELL_TIMEOUT_MS } from '../../src/remote/win-security.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { createSession } from '../../src/tui/session.js';
import { pinSharedAncestorTimes } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

const windows = process.platform === 'win32';
const coordName = `.hm-coord-test-${process.pid}`;

function setupDirs(t) {
  clearWindowsCoordParentCache();
  t.after(() => clearWindowsCoordParentCache());
  const base = windows ? os.userInfo().homedir : os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'hm-1092-')));
  t.after(() => rmTemp(root));
  const parent = path.join(root, 'parent');
  const profile = path.join(parent, 'profile');
  const alt = path.join(root, 'alt');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(alt, { mode: 0o700 });
  const entry = path.join(profile, coordName);

  pinSharedAncestorTimes(t, root);
  return { root, parent, profile, entry, alt };
}

function makeFakeAsyncSpawn({ stdout = 'trusted=yes\n', stderr = '', exitCode = 0, delayMs = 5, neverClose = false } = {}) {
  const calls = [];
  const spawn = (exe, args, opts) => {
    const child = new EventEmitter();
    const stdin = new EventEmitter();
    const out = new EventEmitter();
    const err = new EventEmitter();
    let unrefCount = 0;
    let killed = false;
    stdin.end = () => {};
    stdin.write = () => {};
    stdin.unref = () => { unrefCount += 1; };
    out.setEncoding = () => {};
    out.unref = () => { unrefCount += 1; };
    err.setEncoding = () => {};
    err.unref = () => { unrefCount += 1; };
    child.stdin = stdin;
    child.stdout = out;
    child.stderr = err;
    child.unref = () => { unrefCount += 1; };
    child.kill = () => { killed = true; };
    const record = { exe, args, opts, getUnrefCount: () => unrefCount, wasKilled: () => killed };
    calls.push(record);
    if (!neverClose) {
      setTimeout(() => {
        if (killed) return;
        if (stdout) out.emit('data', stdout);
        if (stderr) err.emit('data', stderr);
        child.emit('close', exitCode, null);
      }, delayMs);
    }
    return child;
  };
  return { spawn, calls };
}

test('#1305 awaited inventory checks keep the Windows worker alive and cancel on exit', async t => {
  const { profile } = setupDirs(t);
  t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const probes = [];
  const writes = [];
  const session = {
    opts: {}, state: { harnesses: [], utilities: [] }, lifecycle: { exited: false }, services: {},
    screen: { beginBusy() {}, endBusy() {}, render() {} },
    saveInventoryCacheSvc: snapshot => writes.push(snapshot),
  };
  const inventory = session.inventory = new InventoryController(session);
  const refresh = session.refresh = new RefreshController(session);
  inventory.needsWindowsCoordWarmup = () => true;
  inventory.inventoryLive.harnesses = [];
  const verify = t.mock.method(getDefaultWindowsCoordVerifier(), 'verifyAsync', async (_path, _dirs, opts) => {
    probes.push(opts);
    session.lifecycle.exited = true;
    refresh.cancelRefreshAbort();
    return new Map([['trusted', 'yes']]);
  });
  for (const run of [
    () => refresh.refreshAll(),
    () => refresh.refreshVersionsOnly(),
    () => refresh.refreshTarget({ kind: 'harness', id: 'demo', name: 'Demo' }),
    () => {
      refresh.refreshAbortController = new AbortController();
      return inventory.persistInventoryCache(0, undefined, refresh.refreshAbortController.signal);
    },
  ]) {
    session.lifecycle.exited = false;
    await run();
    assert.equal(probes.length, 1);
    const probe = probes.pop();
    assert.equal(probe.unref, false);
    assert.equal(probe.signal?.aborted, true);
    assert.equal(refresh.targetRefreshControllers.size, 0);
    assert.equal(refresh.refreshAbortController, null);
    assert.deepEqual(writes, []);
  }

  // A successful probe must still respect invalidation while the write was pending.
  session.lifecycle.exited = false;
  verify.mock.mockImplementation(async () => new Map([['trusted', 'yes']]));
  const { signal } = new AbortController();
  const pending = inventory.persistInventoryCache(0, undefined, signal);
  inventory.invalidateInventory(undefined, { memoryOnly: true });
  inventory.inventoryLive.harnesses = [];
  await pending;
  assert.deepEqual(writes, []);
  clearWindowsCoordParentCache();
  await inventory.persistInventoryCache(inventory.inventoryGeneration, undefined, signal);
  assert.deepEqual(writes, [{ harnesses: [] }]);
});

test('windowsCoordParent caches unchanged directories strictly and re-verifies on any timestamp drift', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let psCalls = 0;
  let lastEnv = null;
  const runPowerShell = (_script, opts) => {
    psCalls += 1;
    lastEnv = opts?.env || null;
    return new Map([['trusted', 'yes']]);
  };
  let clock = 10_000;
  const now = () => clock;

  assert.equal(hasFreshWindowsCoordParentCache(coordName, true, { now }), false);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);
  assert.deepEqual(lastEnv, { HM_COORD_DEEPEST: s.entry, HM_COORD_PRIVATE_DIRS: '2' });
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true, { now }), true);

  // Repeated read/check calls with unchanged stats reuse the cached validation without calling verifier.
  for (let i = 0; i < 4; i++) {
    clock += 100;
    assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  }
  assert.equal(psCalls, 1);

  // ANY timestamp change inside entry (even ctimeNs === mtimeNs from child write) MUST miss the
  // stat cache and re-run live ACL verification (fail-closed against DACL change + child write).
  const bumpedTs = new Date(Date.now() + 10_000);
  fs.utimesSync(s.entry, bumpedTs, bumpedTs);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 2);

  // Bounded retry on transient same-identity timestamp churn during verification succeeds on retry.
  clearWindowsCoordParentCache();
  let churnAttempts = 0;
  const churnDuringFirstAttempt = () => {
    churnAttempts += 1;
    if (churnAttempts === 1) {
      const retryTs = new Date(Date.now() + 20_000);
      fs.utimesSync(s.entry, retryTs, retryTs);
    }
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: churnDuringFirstAttempt, now }), s.profile);
  assert.equal(churnAttempts, 2, 'same-identity timestamp churn during verification should retry cleanly');

  // Absent entry created as a real directory by another process mid-verification retries with PRIVATE_DIRS=2.
  clearWindowsCoordParentCache();
  rmTemp(s.entry);
  const raceEnvs = [];
  const dirCreatedMidFlight = (_script, opts) => {
    raceEnvs.push(opts?.env);
    if (raceEnvs.length === 1) fs.mkdirSync(s.entry, { mode: 0o700 });
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: dirCreatedMidFlight, now }), s.profile);
  assert.equal(raceEnvs.length, 2);
  assert.equal(raceEnvs[0].HM_COORD_PRIVATE_DIRS, '1');
  assert.equal(raceEnvs[1].HM_COORD_PRIVATE_DIRS, '2');

  // Absent entry replaced by a symlink mid-verification fails closed immediately without retrying.
  clearWindowsCoordParentCache();
  rmTemp(s.entry);
  let symCalls = 0;
  const symlinkCreatedMidFlight = () => {
    symCalls += 1;
    fs.symlinkSync(s.alt, s.entry, windows ? 'junction' : 'dir');
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: symlinkCreatedMidFlight, now }), null);
  assert.equal(symCalls, 1);
});

test('windowsCoordParent invalidates cache when entry transitions between absent and present', t => {
  const s = setupDirs(t);
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  const envs = [];
  const runPowerShell = (_script, opts) => {
    envs.push(opts?.env);
    return new Map([['trusted', 'yes']]);
  };
  const now = () => 20_000;

  // Entry absent + create=true validates profile only (HM_COORD_PRIVATE_DIRS=1).
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(envs.length, 1);
  assert.deepEqual(envs[0], { HM_COORD_DEEPEST: s.profile, HM_COORD_PRIVATE_DIRS: '1' });

  // Once entry exists, cached entryExisted=false must NOT be reused — entry must be ACL-checked.
  fs.mkdirSync(s.entry, { mode: 0o700 });
  assert.equal(windowsCoordParent(coordName, false, { runPowerShell, now }), s.profile);
  assert.equal(envs.length, 2);
  assert.deepEqual(envs[1], { HM_COORD_DEEPEST: s.entry, HM_COORD_PRIVATE_DIRS: '2' });

  // Subsequent call with entry still present hits cache.
  assert.equal(windowsCoordParent(coordName, false, { runPowerShell, now }), s.profile);
  assert.equal(envs.length, 2);

  // Deleting entry fails closed for create=false without spawning, and re-verifies for create=true.
  rmTemp(s.entry);
  assert.equal(windowsCoordParent(coordName, false, { runPowerShell, now }), null);
  assert.equal(envs.length, 2);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(envs.length, 3);
  assert.deepEqual(envs[2], { HM_COORD_DEEPEST: s.profile, HM_COORD_PRIVATE_DIRS: '1' });
});

test('windowsCoordParent fails closed and re-verifies on directory replacement of entry, profile, or ancestor', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let psCalls = 0;
  let allowTrust = true;
  const runPowerShell = () => {
    psCalls += 1;
    if (!allowTrust) throw new Error('Untrusted owner');
    return new Map([['trusted', 'yes']]);
  };
  const now = () => 30_000;

  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);

  // 1. Replace entry with a brand-new directory (new inode/birthtime).
  const movedEntry = path.join(s.alt, 'old-entry');
  fs.renameSync(s.entry, movedEntry);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 2);

  // 2. Replace profile directory and fail ACL check: must throw and leave cache evicted.
  const movedProfile = path.join(s.alt, 'old-profile');
  fs.renameSync(s.profile, movedProfile);
  fs.mkdirSync(s.profile, { mode: 0o700 });
  fs.mkdirSync(s.entry, { mode: 0o700 });
  allowTrust = false;
  assert.throws(() => windowsCoordParent(coordName, true, { runPowerShell, now }), /Untrusted owner/);
  assert.equal(psCalls, 3);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true, { now }), false);

  // Re-establish trust, then replace an ancestor strictly above profile.
  allowTrust = true;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 4);

  const movedParent = path.join(s.alt, 'old-parent');
  fs.renameSync(s.parent, movedParent);
  fs.mkdirSync(s.entry, { recursive: true, mode: 0o700 });
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 5);
});

test('windowsCoordParent fails closed immediately when entry, profile, or ancestor becomes a symlink/junction', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let psCalls = 0;
  const runPowerShell = () => {
    psCalls += 1;
    return new Map([['trusted', 'yes']]);
  };
  const now = () => 40_000;
  const linkType = windows ? 'junction' : 'dir';

  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);

  // Entry swapped with symlink/junction.
  rmTemp(s.entry);
  fs.symlinkSync(s.alt, s.entry, linkType);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), null);
  assert.equal(psCalls, 1);

  // Restore entry and repopulate cache, then swap profile with symlink/junction.
  fs.unlinkSync(s.entry);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 2);

  rmTemp(s.profile);
  fs.symlinkSync(s.alt, s.profile, linkType);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), null);
  assert.equal(psCalls, 2);

  // Restore profile and repopulate cache, then swap ancestor above profile with symlink/junction.
  fs.unlinkSync(s.profile);
  fs.mkdirSync(s.entry, { recursive: true, mode: 0o700 });
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 3);

  const realParent = path.join(s.alt, 'real-parent');
  fs.renameSync(s.parent, realParent);
  fs.symlinkSync(realParent, s.parent, linkType);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), null);
  assert.equal(psCalls, 3);
});

test('windowsCoordParent invalidates cache on metadata-only ctimeNs / ACL change and POSIX mode change', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let psCalls = 0;
  let rejectAcl = false;
  const runPowerShell = () => {
    psCalls += 1;
    if (rejectAcl) throw new Error('Untrusted write access');
    return new Map([['trusted', 'yes']]);
  };
  const now = () => 50_000;

  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);

  // Simulate NTFS icacls (advances ctimeNs without advancing mtimeNs) on entry, profile, and ancestor.
  let ctimeTarget = null;
  const origLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (p, ...args) => {
    const st = origLstat(p, ...args);
    if (st && p === ctimeTarget) {
      return new Proxy(st, {
        get(target, prop, receiver) {
          if (prop === 'ctimeNs') return target.ctimeNs + 5_000_000n;
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    }
    return st;
  });

  // ACL change on entry -> must miss cache and re-run PowerShell (failing closed on rejection).
  ctimeTarget = s.entry;
  rejectAcl = true;
  assert.throws(() => windowsCoordParent(coordName, true, { runPowerShell, now }), /Untrusted write access/);
  assert.equal(psCalls, 2);

  // Re-validate cleanly, then simulate ACL change on profile.
  ctimeTarget = null;
  rejectAcl = false;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 3);
  ctimeTarget = s.profile;
  rejectAcl = true;
  assert.throws(() => windowsCoordParent(coordName, true, { runPowerShell, now }), /Untrusted write access/);
  assert.equal(psCalls, 4);

  // Re-validate cleanly, then simulate ACL change on ancestor above profile.
  ctimeTarget = null;
  rejectAcl = false;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 5);
  ctimeTarget = s.parent;
  rejectAcl = true;
  assert.throws(() => windowsCoordParent(coordName, true, { runPowerShell, now }), /Untrusted write access/);
  assert.equal(psCalls, 6);

  // Real POSIX mode change invalidates immediately as well.
  if (!windows) {
    ctimeTarget = null;
    rejectAcl = false;
    assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
    assert.equal(psCalls, 7);
    fs.chmodSync(s.entry, 0o755);
    assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
    assert.equal(psCalls, 8);
  }
});

test('windowsCoordParent expires on TTL, clock rollback, and explicit cache invalidation', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let psCalls = 0;
  const runPowerShell = () => {
    psCalls += 1;
    return new Map([['trusted', 'yes']]);
  };
  let clock = 100_000;
  const now = () => clock;

  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);

  clock = 100_000 + WINDOWS_COORD_PARENT_CACHE_TTL_MS - 1;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 1);

  clock = 100_000 + WINDOWS_COORD_PARENT_CACHE_TTL_MS;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 2);

  // Clock rollback fails closed and re-verifies.
  clock = 50_000;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 3);

  // Explicit cache invalidation forces re-verification.
  clearWindowsCoordParentCache();
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell, now }), s.profile);
  assert.equal(psCalls, 4);
});

test('active trust expires on cache clear or directory metadata changes, even inside a lock', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  let checks = 0;
  const reject = () => {
    checks++;
    return new Map([['trusted', 'no']]);
  };
  const read = () => windowsCoordParent(coordName, false, { runPowerShell: reject });
  for (const dir of [null, s.entry, s.profile, s.parent]) {
    runWithActiveWindowsCoordParent(s.profile, s.profile, () => {
      assert.equal(read(), s.profile);
      if (dir) fs.utimesSync(dir, 1_000_000, 1_000_000);
      else clearWindowsCoordParentCache();
      assert.equal(read(), null);
    }, s.entry);
  }
  assert.equal(checks, 4);
});

test('a rejected live check evicts prior trust for sync and async callers', async t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  const prime = () => windowsCoordParent(coordName, true, { runPowerShell: () => new Map([['trusted', 'yes']]) });
  const deny = () => new Map([['trusted', 'no']]);
  assert.equal(prime(), s.profile);
  runWithActiveWindowsCoordParent(s.profile, s.profile, () => {
    assert.equal(windowsCoordParent(coordName, true, { bypassCache: true, runPowerShell: deny }), null);
    assert.equal(windowsCoordParent(coordName, true, { runPowerShell: deny }), null);
  }, s.entry);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
  assert.equal(prime(), s.profile);
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { bypassCache: true, runPowerShellAsync: deny }), null);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('windowsCoordParent detects TOCTOU swap during verification, never caches untrusted results, and rejects unsafe coordName', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  // Path traversal / invalid coordName rejected before PowerShell.
  let psCalls = 0;
  const countPs = () => {
    psCalls += 1;
    return new Map([['trusted', 'yes']]);
  };
  for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'bad\0name']) {
    assert.equal(windowsCoordParent(bad, true, { runPowerShell: countPs }), null);
  }
  assert.equal(psCalls, 0);

  // Negative result is never cached.
  let negativeCalls = 0;
  const untrustedPs = () => {
    negativeCalls += 1;
    return new Map([['trusted', 'no']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: untrustedPs }), null);
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: untrustedPs }), null);
  assert.equal(negativeCalls, 2);

  // TOCTOU swap while PowerShell is running fails closed and does not populate cache.
  const toctouPs = () => {
    const moved = path.join(s.alt, 'swapped-midflight');
    fs.renameSync(s.entry, moved);
    fs.mkdirSync(s.entry, { mode: 0o700 });
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell: toctouPs }), null);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('sync verification survives competing lockfile churn and fails closed on persistent changes', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  let probes = 0;
  const start = Date.now();
  let changes = 5;
  const runPowerShell = () => {
    if (++probes <= changes) {
      const stamp = new Date(start + probes * 1000);
      fs.utimesSync(s.entry, stamp, stamp);
    }
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell }), s.profile);
  assert.equal(probes, 6);

  clearWindowsCoordParentCache();
  probes = 0;
  changes = 11;
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell }), null);
  assert.equal(probes, 10);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('sync verification rejects directory replacement between probes', t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  const moved = path.join(s.alt, 'moved');
  let probes = 0;
  t.mock.method(os, 'userInfo', () => {
    if (probes === 1 && !fs.existsSync(moved)) {
      fs.renameSync(s.entry, moved);
      fs.mkdirSync(s.entry, { mode: 0o700 });
    }
    return { homedir: s.profile };
  });
  const runPowerShell = () => {
    if (++probes === 1) {
      const stamp = new Date(Date.now() + 5000);
      fs.utimesSync(s.entry, stamp, stamp);
    }
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(windowsCoordParent(coordName, true, { runPowerShell }), null);
  assert.ok(fs.existsSync(moved));
  assert.equal(probes, 1);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('async verification survives competing lockfile churn but stops on ACL failure', async t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  let probes = 0;
  const start = Date.now();
  const runPowerShellAsync = async () => {
    if (++probes <= 5) {
      const stamp = new Date(start + probes * 1000);
      fs.utimesSync(s.entry, stamp, stamp);
    }
    assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
    return new Map([['trusted', 'yes']]);
  };
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync }), s.profile);
  assert.equal(probes, 6, 'each changed snapshot needs another full verification');
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), true);

  clearWindowsCoordParentCache();
  probes = 0;
  const denied = async () => {
    if (probes === 0) return runPowerShellAsync();
    probes++;
    return new Map();
  };
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync: denied }), null);
  assert.equal(probes, 2);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('async verification rejects directory replacement during the retry delay', async t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  let probes = 0;
  const runPowerShellAsync = async () => {
    if (++probes === 1) {
      const stamp = new Date(Date.now() + 5000);
      fs.utimesSync(s.entry, stamp, stamp);
    }
    return new Map([['trusted', 'yes']]);
  };
  // The verifier reads the clock immediately before comparing the post-probe timestamps.
  // Swap the directory on the next yield, after that comparison requests a retry.
  const moved = path.join(s.alt, 'moved');
  const now = () => {
    if (probes === 1) queueMicrotask(() => {
      fs.renameSync(s.entry, moved);
      fs.mkdirSync(s.entry, { mode: 0o700 });
    });
    return Date.now();
  };
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync, now }), null);
  assert.ok(fs.existsSync(moved));
  assert.equal(probes, 1);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});

test('runWithoutSyncWindowsCoordParent never spawns sync PowerShell and warmWindowsCoordParentAsync deduplicates', async t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  let syncCalls = 0;
  let asyncCalls = 0;
  let resolvePs = null;
  const runPowerShell = () => {
    syncCalls += 1;
    throw new Error('sync PowerShell must never be called inside non-blocking guard');
  };
  const runPowerShellAsync = () => {
    asyncCalls += 1;
    return new Promise((resolve) => {
      resolvePs = () => resolve(new Map([['trusted', 'yes']]));
    });
  };

  assert.equal(isWindowsCoordParentSyncBlocked(), false);
  const coldResult = runWithoutSyncWindowsCoordParent(() => {
    assert.equal(isWindowsCoordParentSyncBlocked(), true);
    assert.equal(runAllowingSyncWindowsCoordParent(() => isWindowsCoordParentSyncBlocked()), false);
    return windowsCoordParent(coordName, true, { runPowerShell, runPowerShellAsync });
  });
  assert.equal(coldResult, null, 'cold cache under sync guard must fail closed without sync PowerShell');
  assert.equal(syncCalls, 0);
  await Promise.resolve();
  assert.equal(asyncCalls, 1, 'cold miss under sync guard should kick off background async warmup');

  // Concurrent async warmups with matching unref policy share one in-flight verification, while
  // foreground (unref: false) and background (unref: true) do not share an unref'd handle.
  const p1 = warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync, unref: true });
  const p2 = warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync, unref: true });
  await Promise.resolve();
  assert.equal(asyncCalls, 1, 'concurrent warmups with same unref policy should coalesce');
  resolvePs();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, s.profile);
  assert.equal(r2, s.profile);

  // Now the cache is warm: non-blocking sync calls hit the cache immediately with zero PowerShell spawns.
  const warmResult = runWithoutSyncWindowsCoordParent(() =>
    windowsCoordParent(coordName, true, { runPowerShell, runPowerShellAsync })
  );
  assert.equal(warmResult, s.profile);
  assert.equal(syncCalls, 0);
  assert.equal(asyncCalls, 1);

  // Explicit invalidation while an async verification is in flight prevents stale cache repopulation.
  clearWindowsCoordParentCache();
  let resolveStale = null;
  const slowAsync = () =>
    new Promise((resolve) => {
      resolveStale = () => resolve(new Map([['trusted', 'yes']]));
    });
  const inflight = warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync: slowAsync });
  await Promise.resolve();
  clearWindowsCoordParentCache();
  resolveStale();
  assert.equal(await inflight, null);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);

  // Synchronous throw from runPowerShellAsync must fail closed to null and clean up in-flight map
  // so subsequent attempts retry instead of sticking on a ReferenceError / rejected promise.
  let syncThrowCalls = 0;
  const throwingAsync = () => {
    syncThrowCalls += 1;
    throw new Error('sync init failed');
  };
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync: throwingAsync }), null);
  assert.equal(await warmWindowsCoordParentAsync(coordName, true, { runPowerShellAsync: throwingAsync }), null);
  assert.equal(syncThrowCalls, 2);
});

test('runTrustedPowerShellAsync enforces trusted root, shell:false, unref, timeout, abort, and exit errors', async () => {
  const ok = makeFakeAsyncSpawn({ stdout: 'trusted=yes\nextra=ok\n' });
  const res = await runTrustedPowerShellAsync('Write-Output 1', {
    env: { HM_TEST: '1' },
    spawn: ok.spawn,
    resolveSystemRoot: () => 'C:\\Windows',
    unref: true,
  });
  assert.equal(res.get('trusted'), 'yes');
  assert.equal(res.get('extra'), 'ok');
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.calls[0].opts.shell, false);
  assert.equal(ok.calls[0].opts.windowsHide, true);
  assert.equal(ok.calls[0].opts.env.HM_TEST, '1');
  assert.equal(ok.calls[0].getUnrefCount(), 4);

  await assert.rejects(
    runTrustedPowerShellAsync('x', { spawn: ok.spawn, resolveSystemRoot: () => null }),
    /system root/
  );

  const fail = makeFakeAsyncSpawn({ exitCode: 1, stderr: 'Untrusted owner: C:\\foo\n' });
  await assert.rejects(
    runTrustedPowerShellAsync('x', { spawn: fail.spawn, resolveSystemRoot: () => 'C:\\Windows' }),
    /Untrusted owner: C:\\foo/
  );

  const slow = makeFakeAsyncSpawn({ neverClose: true });
  await assert.rejects(
    runTrustedPowerShellAsync('x', {
      spawn: slow.spawn,
      resolveSystemRoot: () => 'C:\\Windows',
      timeoutMs: 25,
    }),
    /timed out/
  );
  assert.equal(slow.calls[0].wasKilled(), true);

  const abortable = makeFakeAsyncSpawn({ neverClose: true });
  const ctrl = new AbortController();
  const abortPromise = runTrustedPowerShellAsync('x', {
    spawn: abortable.spawn,
    resolveSystemRoot: () => 'C:\\Windows',
    signal: ctrl.signal,
  });
  ctrl.abort();
  await assert.rejects(abortPromise, { name: 'AbortError' });
  assert.equal(abortable.calls[0].wasKilled(), true);
});

test('withCacheWipeLockAsync holds lock through async callback, retries non-blockingly, and honors AbortSignal', async t => {
  const s = setupDirs(t);
  const target = path.join(s.profile, 'cache');
  fs.mkdirSync(target, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = s.profile;
  process.env.USERPROFILE = s.profile;
  t.after(() => {
    if (savedEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedEnv.HOME;
    if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedEnv.USERPROFILE;
  });

  // Pre-aborted signal never executes fn.
  const preAborted = new AbortController();
  preAborted.abort();
  let ranWhenAborted = false;
  const abortedCode = await withCacheWipeLockAsync(
    target,
    () => { ranWhenAborted = true; },
    { signal: preAborted.signal, onError: (_r, c) => c }
  );
  assert.equal(ranWhenAborted, false);
  assert.equal(abortedCode, 'ABORT_ERR');

  // Lock stays held across async callback settlement; contended waiter uses timer retries (non-blocking)
  // and acquires once the first callback settles.
  let blockedInside = false;
  let releaseFirst = null;
  let markFirstEntered = null;
  const firstEntered = new Promise((resolve) => { markFirstEntered = resolve; });
  let lockHeldWhilePending = false;
  const firstPromise = withCacheWipeLockAsync(target, async () => {
    blockedInside = isWindowsCoordParentSyncBlocked();
    await new Promise((resolve) => {
      releaseFirst = resolve;
      markFirstEntered();
    });
    return 'first-done';
  });

  // Wait for first callback to acquire lock.
  await firstEntered;
  const lockPath = getCacheWipeLockPath(target);
  lockHeldWhilePending = Boolean(lockPath && fs.existsSync(lockPath));
  assert.equal(lockHeldWhilePending, true, 'lockfile must remain held until async callback settles');

  // A synchronous lock attempt in the same process must fail fast (LOCK_BUSY) instead of deadlocking.
  const tSyncStart = Date.now();
  let syncCode = null;
  withCacheWipeLock(target, () => {}, {
    waitMs: 2000,
    onBusy: (_r, c) => { syncCode = c; },
  });
  assert.equal(syncCode, 'LOCK_BUSY');
  assert.ok(Date.now() - tSyncStart < 250, 'sync caller must fail fast rather than wait 2s on its own async lock');

  // A contended waiter must not block timers from firing while waiting, and must succeed after release.
  let timerTicks = 0;
  const tickTimer = setInterval(() => { timerTicks += 1; }, 5);
  const secondPromise = withCacheWipeLockAsync(target, () => 'second-done', { waitMs: 1000 });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(timerTicks > 0, 'contended async lock wait must not block the event loop');

  // Aborting a third contended waiter cancels immediately without waiting for releaseFirst.
  const thirdCtrl = new AbortController();
  let thirdRan = false;
  const thirdPromise = withCacheWipeLockAsync(
    target,
    () => { thirdRan = true; },
    { waitMs: 5000, signal: thirdCtrl.signal, onError: (_r, c) => c }
  );
  await new Promise((r) => setTimeout(r, 15));
  thirdCtrl.abort();
  assert.equal(await thirdPromise, 'ABORT_ERR');
  assert.equal(thirdRan, false);

  releaseFirst();
  clearInterval(tickTimer);
  assert.equal(await firstPromise, 'first-done');
  assert.equal(await secondPromise, 'second-done');
  assert.equal(blockedInside, true);

  // Active locked parent is strictly synchronous: post-await continuations and escaped timers
  // MUST NOT inherit active trust, and replacing the bound coordDir synchronously inside the
  // scope MUST also force re-verification.
  fs.mkdirSync(s.entry, { recursive: true, mode: 0o700 });
  let escapedTimerDone = null;
  let verifierCalledAfterYield = 0;
  await runWithActiveWindowsCoordParent(
    s.profile,
    s.profile,
    async () => {
      // Synchronous preamble reuses active parent without calling verifier.
      assert.equal(
        windowsCoordParent(coordName, false, {
          runPowerShell: () => { throw new Error('must reuse active parent synchronously'); },
        }),
        s.profile
      );
      escapedTimerDone = new Promise((resolve) => {
        setImmediate(() => {
          clearWindowsCoordParentCache();
          windowsCoordParent(coordName, false, {
            runPowerShell: () => {
              verifierCalledAfterYield += 1;
              return new Map([['trusted', 'yes']]);
            },
          });
          resolve();
        });
      });
      // After awaiting, the synchronous scope has popped so re-verification runs.
      await new Promise((r) => setTimeout(r, 5));
      clearWindowsCoordParentCache();
      windowsCoordParent(coordName, false, {
        runPowerShell: () => {
          verifierCalledAfterYield += 1;
          return new Map([['trusted', 'yes']]);
        },
      });
    },
    s.entry
  );
  await escapedTimerDone;
  assert.equal(verifierCalledAfterYield, 2, 'both post-await and escaped-timer calls must re-verify');

  // Replacing the bound coordination directory synchronously inside the scope forces re-verification.
  let replacedReverifyCalls = 0;
  runWithActiveWindowsCoordParent(
    s.profile,
    s.profile,
    () => {
      const moved = path.join(s.alt, 'replaced-active-entry');
      fs.renameSync(s.entry, moved);
      fs.mkdirSync(s.entry, { mode: 0o700 });
      clearWindowsCoordParentCache();
      windowsCoordParent(coordName, false, {
        runPowerShell: () => {
          replacedReverifyCalls += 1;
          return new Map([['trusted', 'yes']]);
        },
      });
    },
    s.entry
  );
  assert.equal(replacedReverifyCalls, 1, 'replacing locked coordDir inside active scope must force re-verification');
});

test('persistent Windows coord verifier reuses one child across sync & async probes and fails closed on errors', async t => {
  const s = setupDirs(t);

  // Verify Base64 line encoding and response parsing.
  const frame = encodeCoordProbeLine('C:\\Users\\t\te\ns t', '2');
  assert.equal(frame.split('\n').length, 2);
  assert.deepEqual(parseCoordProbeResponse('ok\ttrusted=yes'), { ok: true, value: 'trusted=yes' });
  assert.deepEqual(parseCoordProbeResponse('err\tUntrusted owner'), { ok: false, error: 'Untrusted owner' });

  // Persistent client spawns ONE child for multiple sequential probes and resets cleanly after exit.
  let spawns = 0;
  const workingDirs = [];
  const mockSpawn = (_exe, _args, opts) => {
    workingDirs.push(opts.cwd);
    spawns += 1;
    const child = new EventEmitter();
    const stdin = new EventEmitter();
    const out = new EventEmitter();
    const err = new EventEmitter();
    stdin.write = (line) => {
      const [b64] = String(line).trim().split('\t');
      const decoded = Buffer.from(b64, 'base64').toString('utf8');
      setTimeout(() => {
        if (decoded.includes('reject')) out.emit('data', 'err\tUntrusted write access\n');
        else if (decoded.includes('crash')) child.emit('close', 1);
        else out.emit('data', 'ok\ttrusted=yes\n');
      }, 2);
    };
    stdin.unref = () => {};
    stdin.ref = () => {};
    out.setEncoding = () => {};
    out.unref = () => {};
    out.ref = () => {};
    err.setEncoding = () => {};
    err.unref = () => {};
    err.ref = () => {};
    child.stdin = stdin;
    child.stdout = out;
    child.stderr = err;
    child.unref = () => {};
    child.ref = () => {};
    child.kill = () => {};
    return child;
  };
  const client = createPersistentPowerShellClient({
    spawn: mockSpawn,
    getLaunch: () => ({ exe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: [], env: {} }),
    timeoutMs: 1000,
  });
  t.after(() => client.close());

  assert.deepEqual(await client.probe('C:\\Users\\ok', '2'), { ok: true, value: 'trusted=yes' });
  assert.deepEqual(await client.probe('C:\\Users\\ok2', '2'), { ok: true, value: 'trusted=yes' });
  assert.equal(spawns, 1, 'persistent client must reuse a single child across probes');
  assert.deepEqual(await client.probe('C:\\Users\\reject', '2'), { ok: false, error: 'Untrusted write access' });
  assert.equal(spawns, 1, 'ACL rejection must not require respawning the helper');
  const crashed = await client.probe('C:\\Users\\crash', '2');
  assert.equal(crashed.ok, false);
  assert.deepEqual(await client.probe('C:\\Users\\recovered', '2'), { ok: true, value: 'trusted=yes' });
  assert.equal(spawns, 2, 'helper should respawn cleanly after an unexpected child exit');

  const trustedDir = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0';
  assert.deepEqual(workingDirs, [trustedDir, trustedDir], 'neither child may pin the sandbox working directory');

  // End-to-end real Worker + SharedArrayBuffer + Atomics.wait + async postMessage bridge test.
  const workerFile = path.join(s.root, 'mock-coord-worker.mjs');
  const workerHelperUrl = pathToFileURL(path.resolve('src/windows-coord-helper-worker.js')).href;
  fs.writeFileSync(
    workerFile,
    `
    import { parentPort } from 'node:worker_threads';
    import { writeSyncProbeResult } from ${JSON.stringify(workerHelperUrl)};
    let probes = 0;
    parentPort.on('message', (msg) => {
      if (msg.type === 'close') process.exit(0);
      if (msg.type !== 'probe') return;
      probes += 1;
      if (msg.deepest === 'timeout') {
        parentPort.postMessage({ id: msg.id, ok: true, value: 'timeout=' + msg.timeoutMs });
        return;
      }
      const ok = !String(msg.deepest).includes('deny');
      const val = ok ? 'trusted=yes\\nprobes=' + probes : 'Untrusted owner: ' + msg.deepest;
      if (msg.sab instanceof SharedArrayBuffer) {
        writeSyncProbeResult(msg.sab, ok, val);
      } else {
        parentPort.postMessage({ id: msg.id, ok, value: ok ? val : '', error: ok ? '' : val });
      }
    });
    `,
    'utf8'
  );
  const verifier = createWindowsCoordVerifier({ workerUrl: pathToFileURL(workerFile), timeoutMs: 5000 });
  t.after(() => verifier.close());

  const defaults = createWindowsCoordVerifier({ workerUrl: pathToFileURL(workerFile) });
  t.after(() => defaults.close());
  assert.equal((await defaults.verifyAsync('timeout', '2')).get('timeout'), String(TRUSTED_POWERSHELL_TIMEOUT_MS));

  const rSync1 = verifier.verifySync('C:\\Users\\alice', '2');
  const rSync2 = verifier.verifySync('C:\\Users\\alice', '2');
  assert.equal(rSync1.get('trusted'), 'yes');
  assert.equal(rSync1.get('probes'), '1');
  assert.equal(rSync2.get('probes'), '2', 'repeated sync probes must reuse the same worker');
  assert.throws(() => verifier.verifySync('C:\\Users\\deny', '2'), /Untrusted owner/);

  const rAsync = await verifier.verifyAsync('C:\\Users\\alice', '2');
  assert.equal(rAsync.get('trusted'), 'yes');
  assert.equal(rAsync.get('probes'), '4');
  await assert.rejects(verifier.verifyAsync('C:\\Users\\deny', '2'), /Untrusted owner/);

  // Worker must start cleanly even when parent process was launched with `--input-type=module -e`.
  const helperModUrl = pathToFileURL(path.resolve('src/windows-coord-helper.js')).href;
  const workerUrlStr = pathToFileURL(workerFile).href;
  const evalOut = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { createWindowsCoordVerifier } from ${JSON.stringify(helperModUrl)};
       const v = createWindowsCoordVerifier({ workerUrl: new URL(${JSON.stringify(workerUrlStr)}), timeoutMs: 5000 });
       const res = v.verifySync('C:\\\\Users\\\\eval', '2');
       v.close();
       process.stdout.write(res.get('trusted') || '');`,
    ],
    { encoding: 'utf8', shell: false, timeout: 10_000 }
  );
  assert.equal(evalOut, 'yes');
});

test('TUI keypress, tab switch, and status notice handlers run under non-blocking Windows coord guard', async t => {
  const s = setupDirs(t);
  fs.mkdirSync(s.entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.profile }));

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => {} });
  Object.assign(stdout, { isTTY: true, columns: 110, rows: 30 });

  const session = createSession({
    stdin,
    stdout,
    stderr,
    env: { TERM: 'xterm-256color' },
    signalTarget: new EventEmitter(),
    skipInitialRefresh: true,
    exitFn: () => {},
    services: {
      configFileExists: () => false,
      loadConfig: () => ({ ...DEFAULT_CONFIG }),
      saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
      saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanEcosystem: async () => ({ skills: [], mcps: [], rules: [], hooks: [], lsps: [] }),
      scanRunningProcesses: async () => ({ byHarness: {}, processes: [] }),
      checkLatestVersions: async () => ({}),
      loadWslCache: () => ({}),
    },
  });
  assert.ok(session);
  t.after(() => session.lifecycle.exitAltScreen({ skipTty: true }));

  let syncPsCalls = 0;
  const forbiddenSyncPs = () => {
    syncPsCalls += 1;
    throw new Error('spawnSync powershell forbidden on TUI input thread');
  };

  let blockedDuringDispatch = false;
  session.screen.dispatchInput('local', () => {
    blockedDuringDispatch = isWindowsCoordParentSyncBlocked();
    session.bindings.actions.switchToTab('discover');
    // Even if a tab-switch handler triggers windowsCoordParent on a cold cache, sync PowerShell never runs.
    assert.equal(
      windowsCoordParent(coordName, true, {
        runPowerShell: forbiddenSyncPs,
        scheduleBackgroundWarmup: false,
      }),
      null
    );
  });
  assert.equal(blockedDuringDispatch, true);
  assert.equal(syncPsCalls, 0);

  // Also verify real stdin keypress routing through InputController runs inside the non-blocking guard.
  session.input.start();
  let blockedDuringKeypress = false;
  const origHandleKeypress = session.bindings.handleKeypress;
  session.bindings.handleKeypress = async (...args) => {
    blockedDuringKeypress = isWindowsCoordParentSyncBlocked();
    assert.equal(
      windowsCoordParent(coordName, true, {
        runPowerShell: forbiddenSyncPs,
        scheduleBackgroundWarmup: false,
      }),
      null
    );
    return origHandleKeypress(...args);
  };
  stdin.write('2');
  // Flush microtasks/streams so readline emits the keypress.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(blockedDuringKeypress, true);
  assert.equal(syncPsCalls, 0);

  // Status notice updates also run inside the non-blocking guard.
  let blockedDuringNotice = false;
  const origRender = session.screen.render;
  session.screen.render = (...args) => origRender(...args);
  session.notices.setNotice('info', 'Switched tab');
  // Verify direct notice hook path cannot run sync PowerShell either.
  const origRecord = session.notices.recordTuiError;
  session.notices.recordTuiError = () => {
    blockedDuringNotice = isWindowsCoordParentSyncBlocked();
    assert.equal(
      windowsCoordParent(coordName, true, {
        runPowerShell: forbiddenSyncPs,
        scheduleBackgroundWarmup: false,
      }),
      null
    );
  };
  session.notices.setNotice('error', 'Transient status notice');
  session.notices.recordTuiError = origRecord;
  assert.equal(blockedDuringNotice, true);
  assert.equal(syncPsCalls, 0);
});
