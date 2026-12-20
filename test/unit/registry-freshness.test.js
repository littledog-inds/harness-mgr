import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { rmTemp } from '../helpers/rm-temp.js';

const registryUrl = 'https://example.invalid/registry.json';
const data = { schemaVersion: 2, utilities: [{ id: 'cached', name: 'Cached' }] };
const ttl = 6 * 60 * 60 * 1000;

test('#1335 registry freshness before and after Windows coordination warmup', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1335-')));
  t.after(() => rmTemp(root));
  const oldConfig = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = path.join(root, 'config');
  t.after(() => {
    if (oldConfig === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = oldConfig;
  });

  // platform.js captures IS_WIN at import. An empty profile keeps coordination cold
  // without invoking PowerShell, including on non-Windows hosts.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', platform));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  const { getRegistryCacheFilePath, refreshRemoteRegistry, writeCachedRemoteRegistry } = await import('../../src/registry.js');
  const { runWithoutSyncWindowsCoordParent } = await import('../../src/windows-coord-parent.js');
  const { writeFileAtomic } = await import('../../src/fs-safe.js');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);

  for (const warmed of [false, true]) {
    for (const [label, fetchedAt, fresh] of [
      ['future by 1 ms', now + 1, false],
      ['non-finite', 'Infinity', false],
      ['age zero', now, true],
      ['just before expiry', now - ttl + 1, true],
      ['at expiry', now - ttl, false],
    ]) {
      await t.test(`${warmed ? 'warmed' : 'normal'} cache: ${label}`, async t => {
        const cacheDir = fs.mkdtempSync(path.join(root, 'cache-'));
        const file = getRegistryCacheFilePath(registryUrl, cacheDir);
        const seed = () => writeFileAtomic(file, JSON.stringify({ url: registryUrl, data, fetchedAt }), { mode: 0o600 });
        // Stop at the network boundary so no real Windows lock is required.
        const fetchFn = t.mock.fn(async () => new Response(null, { status: 404 }));
        const refresh = () => refreshRemoteRegistry({ registryUrl, cacheDir, fetchFn, offline: false, env: {} });
        if (!warmed) seed();
        const pending = warmed ? runWithoutSyncWindowsCoordParent(refresh) : refresh();
        // A fresh hit here proves the second lookup ran after the initial miss.
        if (warmed) seed();
        const result = await pending;
        assert.equal(fetchFn.mock.callCount(), fresh ? 0 : 1);
        if (fresh) {
          assert.equal(result.cached, true);
          assert.equal(result.registry.fetchedAt, fetchedAt);
        } else {
          assert.equal(result.error, 'HTTP 404');
        }
      });
    }
  }

  await t.test('explicit non-finite timestamps cannot become fresh writes', () => {
    for (const fetchedAt of [NaN, Infinity, -Infinity]) {
      assert.equal(writeCachedRemoteRegistry(data, registryUrl, fetchedAt, root), false);
      assert.equal(writeCachedRemoteRegistry(data, registryUrl, { fetchedAt, cacheDir: root }), false);
    }
    assert.equal(fs.existsSync(getRegistryCacheFilePath(registryUrl, root)), false);
  });
});
