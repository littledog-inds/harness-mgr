import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  IS_WIN,
  getCacheDir,
  getConfigDir,
  getDefaultCacheDir,
  getLegacyCacheDir,
  getLegacyConfigDir,
  migrateLegacyAppDirs,
  readPlatformEnvVar,
  resolveEnvHomeDir,
} from '../../src/platform.js';
import {
  configFileExists,
  getConfigPath,
  loadConfig,
  loadConfigReadOnly,
  loadConfigStrict,
  saveConfig,
} from '../../src/config.js';
import { clearLocalCachesAndActivityLog } from '../../src/local-data.js';
import { getLocalSbomPaths } from '../../src/repro/auto-sbom.js';
import { captureReproBundle } from '../../src/repro/capture.js';
import { anonymizeReproText, createReproAnonymizer } from '../../src/repro/redact.js';
import { findPendingLegacyBackupDir } from '../../src/cli/safety.js';
import {
  createTroubleshootSession,
  discoverTroubleshootSession,
  resolveTroubleshootSessionsRoot,
} from '../../src/troubleshoot-session.js';
import { prepareTroubleshootSessionLaunch } from '../../src/tui/troubleshoot-return.js';
import { getInventoryCachePath, loadInventoryCache, saveInventoryCache } from '../../src/inventory-cache.js';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function withAmbientEnv(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeIsolatedHomeEnv(homeDir) {
  return IS_WIN ? { USERPROFILE: homeDir } : { HOME: homeDir };
}

test('#1093: POSIX env.HOME without XDG_* isolates all 5 dir helpers from ambient process.env and os.homedir()', () => {
  withAmbientEnv(
    {
      HOME: '/ambient/host-home',
      XDG_CONFIG_HOME: '/ambient/xdg-config',
      XDG_CACHE_HOME: '/ambient/xdg-cache',
      HM_CACHE_DIR: '/ambient/hm-cache',
    },
    () => {
      for (const platform of ['linux', 'darwin']) {
        const env = { HOME: '/tmp/isolated' };
        assert.equal(getConfigDir({ env, platform }), '/tmp/isolated/.config/harness-mgr');
        assert.equal(getDefaultCacheDir({ env, platform }), '/tmp/isolated/.cache/harness-mgr');
        assert.equal(getCacheDir({ env, platform }), '/tmp/isolated/.cache/harness-mgr');
        assert.equal(getLegacyConfigDir({ env, platform }), '/tmp/isolated/.config/harness-manager');
        assert.equal(getLegacyCacheDir({ env, platform }), '/tmp/isolated/.cache/harness-manager');
      }
    }
  );
});

test('#1093: POSIX XDG_* and HM_CACHE_DIR precedence, trimming, and case sensitivity', () => {
  const xdgEnv = {
    HOME: '/tmp/isolated',
    XDG_CONFIG_HOME: '/tmp/xdg-cfg',
    XDG_CACHE_HOME: '/tmp/xdg-cache',
  };
  assert.equal(getConfigDir({ env: xdgEnv, platform: 'linux' }), '/tmp/xdg-cfg/harness-mgr');
  assert.equal(getDefaultCacheDir({ env: xdgEnv, platform: 'linux' }), '/tmp/xdg-cache/harness-mgr');
  assert.equal(getCacheDir({ env: xdgEnv, platform: 'linux' }), '/tmp/xdg-cache/harness-mgr');
  assert.equal(getLegacyConfigDir({ env: xdgEnv, platform: 'linux' }), '/tmp/xdg-cfg/harness-manager');
  assert.equal(getLegacyCacheDir({ env: xdgEnv, platform: 'linux' }), '/tmp/xdg-cache/harness-manager');

  const cacheOverrideEnv = {
    ...xdgEnv,
    HM_CACHE_DIR: '  /tmp/custom-hm-cache  ',
  };
  assert.equal(getCacheDir({ env: cacheOverrideEnv, platform: 'linux' }), '/tmp/custom-hm-cache');
  assert.equal(getDefaultCacheDir({ env: cacheOverrideEnv, platform: 'linux' }), '/tmp/xdg-cache/harness-mgr');
  assert.equal(getLegacyCacheDir({ env: cacheOverrideEnv, platform: 'linux' }), '/tmp/xdg-cache/harness-manager');

  // Significant trailing/leading spaces in non-blank POSIX paths are preserved verbatim
  const spacedEnv = {
    HOME: '/tmp/home ',
    XDG_CONFIG_HOME: '/tmp/config ',
    XDG_CACHE_HOME: '/tmp/cache ',
  };
  assert.equal(getConfigDir({ env: spacedEnv, platform: 'linux' }), '/tmp/config /harness-mgr');
  assert.equal(getCacheDir({ env: spacedEnv, platform: 'linux' }), '/tmp/cache /harness-mgr');
  assert.equal(getConfigDir({ env: { HOME: '/tmp/home ' }, platform: 'linux' }), '/tmp/home /.config/harness-mgr');

  // Relative XDG_* paths remain backwards-compatible with existing setups (e.g. XDG_CONFIG_HOME=./state)
  const relXdgEnv = { HOME: '/tmp/isolated', XDG_CONFIG_HOME: './state', XDG_CACHE_HOME: './cache-state' };
  assert.equal(getConfigDir({ env: relXdgEnv, platform: 'linux' }), 'state/harness-mgr');
  assert.equal(getCacheDir({ env: relXdgEnv, platform: 'linux' }), 'cache-state/harness-mgr');

  // Whitespace-only XDG_* and HM_CACHE_DIR fall back cleanly to env.HOME
  const blankEnv = {
    HOME: '/tmp/isolated',
    XDG_CONFIG_HOME: '   ',
    XDG_CACHE_HOME: '',
    HM_CACHE_DIR: '  ',
  };
  assert.equal(getConfigDir({ env: blankEnv, platform: 'linux' }), '/tmp/isolated/.config/harness-mgr');
  assert.equal(getCacheDir({ env: blankEnv, platform: 'linux' }), '/tmp/isolated/.cache/harness-mgr');

  // POSIX env names are case-sensitive: lowercase home/xdg_* do not override uppercase vars
  const lowerEnv = { home: '/tmp/lower', xdg_config_home: '/tmp/lower-cfg', hm_cache_dir: '/tmp/lower-cache' };
  const hostHome = os.homedir();
  assert.equal(getConfigDir({ env: lowerEnv, platform: 'linux' }), path.posix.join(hostHome, '.config', 'harness-mgr'));
  assert.equal(getCacheDir({ env: lowerEnv, platform: 'linux' }), path.posix.join(hostHome, '.cache', 'harness-mgr'));

  // Empty env object still ignores ambient process.env overrides and falls back to os.homedir()
  withAmbientEnv(
    { XDG_CONFIG_HOME: '/ambient/xdg-cfg', XDG_CACHE_HOME: '/ambient/xdg-cache', HM_CACHE_DIR: '/ambient/hm-cache' },
    () => {
      assert.equal(getConfigDir({ env: {}, platform: 'linux' }), path.posix.join(hostHome, '.config', 'harness-mgr'));
      assert.equal(getCacheDir({ env: {}, platform: 'linux' }), path.posix.join(hostHome, '.cache', 'harness-mgr'));
    }
  );
});

test('#1093: Windows LOCALAPPDATA / USERPROFILE / HOMEDRIVE+HOMEPATH / HM_CACHE_DIR matched case-insensitively', () => {
  withAmbientEnv(
    {
      LOCALAPPDATA: 'C:\\Ambient\\Local',
      USERPROFILE: 'C:\\Users\\ambient',
      HM_CACHE_DIR: 'C:\\Ambient\\Cache',
    },
    () => {
      // Case-insensitive LOCALAPPDATA takes precedence over USERPROFILE
      const mixedLocal = { LocalAppData: 'C:\\Isolated\\Local', UserProfile: 'C:\\Users\\sandbox' };
      assert.equal(getConfigDir({ env: mixedLocal, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-mgr');
      assert.equal(getDefaultCacheDir({ env: mixedLocal, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-mgr');
      assert.equal(getCacheDir({ env: mixedLocal, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-mgr');
      assert.equal(getLegacyConfigDir({ env: mixedLocal, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-manager');
      assert.equal(getLegacyCacheDir({ env: mixedLocal, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-manager');

      const lowerLocal = { localappdata: 'D:\\Alt\\Local' };
      assert.equal(getConfigDir({ env: lowerLocal, platform: 'win32' }), 'D:\\Alt\\Local\\harness-mgr');

      // Duplicate non-canonical Windows aliases sort lexicographically (matching Windows child-process env order)
      const dupLocal = { localappdata: 'D:\\Lower\\Local', LocalAppData: 'D:\\Upper\\Local' };
      assert.equal(getConfigDir({ env: dupLocal, platform: 'win32' }), 'D:\\Upper\\Local\\harness-mgr');

      // Case-insensitive USERPROFILE when LOCALAPPDATA is absent
      const lowerProfile = { userprofile: 'C:\\Users\\sandbox' };
      assert.equal(getConfigDir({ env: lowerProfile, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-mgr');
      assert.equal(getDefaultCacheDir({ env: lowerProfile, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-mgr');
      assert.equal(getCacheDir({ env: lowerProfile, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-mgr');
      assert.equal(getLegacyConfigDir({ env: lowerProfile, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-manager');
      assert.equal(getLegacyCacheDir({ env: lowerProfile, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-manager');

      // Explicit canonical LOCALAPPDATA: undefined clears an inherited mixed-case LocalAppData
      const clearedLocal = {
        LocalAppData: 'C:\\Users\\stale\\AppData\\Local',
        LOCALAPPDATA: undefined,
        USERPROFILE: 'C:\\Users\\sandbox',
      };
      assert.equal(getConfigDir({ env: clearedLocal, platform: 'win32' }), 'C:\\Users\\sandbox\\AppData\\Local\\harness-mgr');

      // Case-insensitive HM_CACHE_DIR overrides LOCALAPPDATA for getCacheDir only
      const winCacheOverride = { localappdata: 'C:\\Isolated\\Local', hm_cache_dir: 'D:\\CustomCache' };
      assert.equal(getCacheDir({ env: winCacheOverride, platform: 'win32' }), 'D:\\CustomCache');
      assert.equal(getDefaultCacheDir({ env: winCacheOverride, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-mgr');
      assert.equal(getLegacyCacheDir({ env: winCacheOverride, platform: 'win32' }), 'C:\\Isolated\\Local\\harness-manager');

      // HOMEDRIVE + HOMEPATH fallback when LOCALAPPDATA and USERPROFILE are absent
      const homeDriveEnv = { homedrive: 'D:', homepath: '\\Users\\sandbox' };
      assert.equal(getConfigDir({ env: homeDriveEnv, platform: 'win32' }), 'D:\\Users\\sandbox\\AppData\\Local\\harness-mgr');

      // Invalid drive-relative HOMEDRIVE+HOMEPATH falls back to os.homedir()
      const badDriveEnv = { HOMEDRIVE: 'D:', HOMEPATH: 'Users\\sandbox' };
      assert.equal(
        getConfigDir({ env: badDriveEnv, platform: 'win32' }),
        path.win32.join(os.homedir(), 'AppData', 'Local', 'harness-mgr')
      );

      // POSIX-only HOME does not spoof Windows home
      assert.equal(
        getConfigDir({ env: { HOME: '/posix/only' }, platform: 'win32' }),
        path.win32.join(os.homedir(), 'AppData', 'Local', 'harness-mgr')
      );

      // Null-prototype env object works cleanly
      const nullProtoEnv = Object.assign(Object.create(null), { localappdata: 'C:\\NullProto\\Local' });
      assert.equal(getConfigDir({ env: nullProtoEnv, platform: 'win32' }), 'C:\\NullProto\\Local\\harness-mgr');
    }
  );
});

test('#1093: zero-arg and nullish-arg callers remain 100% backwards-compatible', () => {
  withTempDir('hm-1093-compat-', (root) => {
    const xdgCfg = path.join(root, 'xdg-cfg');
    const xdgCache = path.join(root, 'xdg-cache');
    const localApp = path.join(root, 'local-app');
    const customCache = path.join(root, 'hm-cache');

    withAmbientEnv(
      {
        XDG_CONFIG_HOME: xdgCfg,
        XDG_CACHE_HOME: xdgCache,
        LOCALAPPDATA: localApp,
        HM_CACHE_DIR: customCache,
      },
      () => {
        const expectedCfgBase = IS_WIN ? localApp : xdgCfg;
        const expectedCacheBase = IS_WIN ? localApp : xdgCache;

        assert.equal(getConfigDir(), path.join(expectedCfgBase, 'harness-mgr'));
        assert.equal(getConfigDir(undefined), path.join(expectedCfgBase, 'harness-mgr'));
        assert.equal(getConfigDir(null), path.join(expectedCfgBase, 'harness-mgr'));
        assert.equal(getConfigDir({}), path.join(expectedCfgBase, 'harness-mgr'));

        assert.equal(getDefaultCacheDir(), path.join(expectedCacheBase, 'harness-mgr'));
        assert.equal(getCacheDir(), path.resolve(customCache));
        assert.equal(getLegacyConfigDir(), path.join(expectedCfgBase, 'harness-manager'));
        assert.equal(getLegacyCacheDir(), path.join(expectedCacheBase, 'harness-manager'));
      }
    );
  });

  // Direct helper edge checks
  assert.equal(readPlatformEnvVar(null, 'HOME', false), '');
  assert.equal(resolveEnvHomeDir({ HOME: '/tmp/posix-home' }, false), '/tmp/posix-home');
  assert.equal(resolveEnvHomeDir({ UserProfile: 'C:\\Users\\alice' }, true), 'C:\\Users\\alice');
});

test('#1093: src/config.js and migrateLegacyAppDirs thread env cleanly for isolated environments', () => {
  withTempDir('hm-1093-config-', (root) => {
    const ambientCfg = path.join(root, 'ambient-cfg');
    const isolatedHome = path.join(root, 'isolated-home');
    fs.mkdirSync(ambientCfg, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(path.join(ambientCfg, 'config.json'), JSON.stringify({ theme: 'ambient-leak' }));

    const env = makeIsolatedHomeEnv(isolatedHome);
    const expectedCfgDir = getConfigDir({ env });
    const expectedLegacyCfgDir = getLegacyConfigDir({ env });

    withAmbientEnv({ HM_CONFIG_DIR: ambientCfg, XDG_CONFIG_HOME: ambientCfg, LOCALAPPDATA: ambientCfg }, () => {
      assert.equal(getConfigPath({ env }), path.join(expectedCfgDir, 'config.json'));
      assert.equal(configFileExists({ env }), false);

      // Legacy config in isolated env is read when canonical does not exist
      fs.mkdirSync(expectedLegacyCfgDir, { recursive: true });
      fs.writeFileSync(path.join(expectedLegacyCfgDir, 'config.json'), JSON.stringify({ theme: 'nord' }));

      const ro = loadConfigReadOnly({ env });
      assert.equal(ro.theme, 'nord');
      const strict = loadConfigStrict({ env });
      assert.equal(strict?.theme, 'nord');

      // loadConfig migrates isolated legacy -> isolated canonical (never touching ambientCfg)
      const loaded = loadConfig({ env });
      assert.equal(loaded.theme, 'nord');
      assert.equal(configFileExists({ env }), true);

      // Fresh isolated home: migrateLegacyAppDirs({ env }) retries backups/ after HM_BACKUP_DIR override clears (without force)
      const deferHome = path.join(root, 'defer-home');
      fs.mkdirSync(deferHome, { recursive: true });
      const deferEnv = makeIsolatedHomeEnv(deferHome);
      const deferLegacyBackups = path.join(getLegacyConfigDir({ env: deferEnv }), 'backups');
      const deferTargetBackups = path.join(getConfigDir({ env: deferEnv }), 'backups');
      fs.mkdirSync(path.join(deferLegacyBackups, 'snapshots'), { recursive: true });
      fs.writeFileSync(path.join(deferLegacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
      const deferredMig = migrateLegacyAppDirs({ env: { ...deferEnv, HM_BACKUP_DIR: deferLegacyBackups } });
      assert.ok(deferredMig.skipped.some((s) => s.reason === 'hm-backup-dir-override'));
      assert.equal(fs.existsSync(deferTargetBackups), false);
      const retryMig = migrateLegacyAppDirs({ env: deferEnv });
      assert.equal(retryMig.errors.length, 0);
      assert.equal(fs.existsSync(path.join(deferTargetBackups, 'snapshots', 's1.json')), true);

      // Host process.env.HM_BACKUP_DIR also protects legacy backups when env omits HM_BACKUP_DIR
      const hostProtHome = path.join(root, 'host-prot-home');
      fs.mkdirSync(hostProtHome, { recursive: true });
      const hostProtEnv = makeIsolatedHomeEnv(hostProtHome);
      const hostProtLegacyBackups = path.join(getLegacyConfigDir({ env: hostProtEnv }), 'backups');
      const hostProtTargetBackups = path.join(getConfigDir({ env: hostProtEnv }), 'backups');
      fs.mkdirSync(path.join(hostProtLegacyBackups, 'snapshots'), { recursive: true });
      fs.writeFileSync(path.join(hostProtLegacyBackups, 'snapshots', 's2.json'), '{"ok":true}');
      withAmbientEnv({ HM_BACKUP_DIR: hostProtLegacyBackups }, () => {
        const protRes = migrateLegacyAppDirs({ env: hostProtEnv });
        assert.ok(protRes.skipped.some((s) => s.reason === 'hm-backup-dir-override'));
        assert.equal(fs.existsSync(hostProtTargetBackups), false);
      });

      // Host process.env.HM_CONFIG_DIR pointing to the legacy dir also prevents injected migration from moving it
      const hostCfgHome = path.join(root, 'host-cfg-prot-home');
      fs.mkdirSync(hostCfgHome, { recursive: true });
      const hostCfgEnv = makeIsolatedHomeEnv(hostCfgHome);
      const hostCfgLegacyDir = getLegacyConfigDir({ env: hostCfgEnv });
      const hostCfgTargetDir = getConfigDir({ env: hostCfgEnv });
      fs.mkdirSync(path.join(hostCfgLegacyDir, 'themes'), { recursive: true });
      fs.writeFileSync(path.join(hostCfgLegacyDir, 'themes', 't.json'), '{}');
      withAmbientEnv({ HM_CONFIG_DIR: hostCfgLegacyDir }, () => {
        migrateLegacyAppDirs({ env: hostCfgEnv });
        assert.equal(fs.existsSync(path.join(hostCfgLegacyDir, 'themes', 't.json')), true, 'active host HM_CONFIG_DIR must stay intact');
        assert.equal(fs.existsSync(path.join(hostCfgTargetDir, 'themes')), false);
      });

      // Host process.env.HM_CONFIG_DIR pointing to targetCfg also prevents injected migration from writing into it
      const hostTargetHome = path.join(root, 'host-target-prot-home');
      fs.mkdirSync(hostTargetHome, { recursive: true });
      const hostTargetEnv = makeIsolatedHomeEnv(hostTargetHome);
      const hostTargetLegacy = getLegacyConfigDir({ env: hostTargetEnv });
      const hostTargetCanon = getConfigDir({ env: hostTargetEnv });
      fs.mkdirSync(hostTargetLegacy, { recursive: true });
      fs.writeFileSync(path.join(hostTargetLegacy, 'config.json'), JSON.stringify({ theme: 'nord' }));
      withAmbientEnv({ HM_CONFIG_DIR: hostTargetCanon }, () => {
        migrateLegacyAppDirs({ env: hostTargetEnv });
        assert.equal(fs.existsSync(path.join(hostTargetCanon, 'config.json')), false, 'host target HM_CONFIG_DIR must not be written');
      });

      // Host process.env.HM_CONFIG_DIR pointing to legacyCache/registry-cache prevents cache migration from moving it
      const hostRegCacheHome = path.join(root, 'host-regcache-home');
      fs.mkdirSync(hostRegCacheHome, { recursive: true });
      const hostRegCacheEnv = makeIsolatedHomeEnv(hostRegCacheHome);
      const hostRegLegacyDir = path.join(getLegacyCacheDir({ env: hostRegCacheEnv }), 'registry-cache');
      const hostRegTargetDir = path.join(getDefaultCacheDir({ env: hostRegCacheEnv }), 'registry-cache');
      fs.mkdirSync(hostRegLegacyDir, { recursive: true });
      fs.writeFileSync(path.join(hostRegLegacyDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
      withAmbientEnv({ HM_CONFIG_DIR: hostRegLegacyDir }, () => {
        migrateLegacyAppDirs({ env: hostRegCacheEnv });
        assert.equal(fs.existsSync(path.join(hostRegLegacyDir, 'config.json')), true, 'host HM_CONFIG_DIR inside legacyCache must stay intact');
        assert.equal(fs.existsSync(hostRegTargetDir), false);
      });

      // Injected HM_CONFIG_DIR inside legacyCache/registry-cache also stops cache migration from moving it
      const injRegHome = path.join(root, 'inj-regcache-home');
      fs.mkdirSync(injRegHome, { recursive: true });
      const injRegBaseEnv = makeIsolatedHomeEnv(injRegHome);
      const injRegLegacyDir = path.join(getLegacyCacheDir({ env: injRegBaseEnv }), 'registry-cache');
      const injRegTargetDir = path.join(getDefaultCacheDir({ env: injRegBaseEnv }), 'registry-cache');
      fs.mkdirSync(injRegLegacyDir, { recursive: true });
      fs.writeFileSync(path.join(injRegLegacyDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
      migrateLegacyAppDirs({ env: { ...injRegBaseEnv, HM_CONFIG_DIR: injRegLegacyDir } });
      assert.equal(fs.existsSync(path.join(injRegLegacyDir, 'config.json')), true, 'injected HM_CONFIG_DIR inside legacyCache must stay intact');
      assert.equal(fs.existsSync(injRegTargetDir), false);

      // Non-owned sibling HM_CACHE_DIR under targetCfg/cache does not block config themes/ migration
      const sibHome = path.join(root, 'sibling-cache-home');
      fs.mkdirSync(sibHome, { recursive: true });
      const sibEnv = makeIsolatedHomeEnv(sibHome);
      const sibLegacyCfg = getLegacyConfigDir({ env: sibEnv });
      const sibTargetCfg = getConfigDir({ env: sibEnv });
      fs.mkdirSync(path.join(sibLegacyCfg, 'themes'), { recursive: true });
      fs.writeFileSync(path.join(sibLegacyCfg, 'themes', 'custom.json'), '{}');
      withAmbientEnv({ HM_CACHE_DIR: path.join(sibTargetCfg, 'cache') }, () => {
        migrateLegacyAppDirs({ env: sibEnv });
        assert.equal(fs.existsSync(path.join(sibTargetCfg, 'themes', 'custom.json')), true, 'themes must migrate beside non-owned cache child');
      });

      // Host HM_BACKUP_DIR inside legacy themes/ protects themes/; HM_CACHE_DIR inside legacy backups/ still migrates themes/
      const perEntryHome = path.join(root, 'per-entry-home');
      fs.mkdirSync(perEntryHome, { recursive: true });
      const perEntryEnv = makeIsolatedHomeEnv(perEntryHome);
      const peLegacyCfg = getLegacyConfigDir({ env: perEntryEnv });
      const peTargetCfg = getConfigDir({ env: perEntryEnv });
      fs.mkdirSync(path.join(peLegacyCfg, 'themes', 'nested-backup'), { recursive: true });
      fs.writeFileSync(path.join(peLegacyCfg, 'themes', 'nested-backup', 'snap.json'), '{}');
      fs.mkdirSync(path.join(peLegacyCfg, 'backups', 'sub-cache'), { recursive: true });
      fs.writeFileSync(path.join(peLegacyCfg, 'backups', 'sub-cache', 'v.json'), '{}');
      withAmbientEnv(
        {
          HM_BACKUP_DIR: path.join(peLegacyCfg, 'themes', 'nested-backup'),
          HM_CACHE_DIR: path.join(peLegacyCfg, 'backups', 'sub-cache'),
        },
        () => {
          const peRes = migrateLegacyAppDirs({ env: perEntryEnv });
          assert.equal(fs.existsSync(path.join(peLegacyCfg, 'themes', 'nested-backup', 'snap.json')), true, 'themes with host HM_BACKUP_DIR must not move');
          assert.equal(fs.existsSync(path.join(peLegacyCfg, 'backups', 'sub-cache', 'v.json')), true, 'backups with host HM_CACHE_DIR must not move');
          assert.equal(fs.existsSync(path.join(peTargetCfg, 'themes')), false);
          assert.ok(peRes.skipped.some((s) => s.reason === 'hm-backup-dir-override'));
        }
      );
      // Clearing HM_BACKUP_DIR lets themes migrate even while HM_CACHE_DIR still protects backups/
      withAmbientEnv({ HM_CACHE_DIR: path.join(peLegacyCfg, 'backups', 'sub-cache') }, () => {
        migrateLegacyAppDirs({ env: perEntryEnv });
        assert.equal(fs.existsSync(path.join(peTargetCfg, 'themes', 'nested-backup', 'snap.json')), true, 'themes migrate once backup override clears');
        assert.equal(fs.existsSync(path.join(peTargetCfg, 'backups')), false, 'backups still protected by HM_CACHE_DIR');
      });

      // Empty legacy dir matching host HM_CONFIG_DIR is NOT removed by rmdirSync
      const emptyProtHome = path.join(root, 'empty-prot-home');
      fs.mkdirSync(emptyProtHome, { recursive: true });
      const emptyProtEnv = makeIsolatedHomeEnv(emptyProtHome);
      const emptyLegacyDir = getLegacyConfigDir({ env: emptyProtEnv });
      fs.mkdirSync(emptyLegacyDir, { recursive: true });
      withAmbientEnv({ HM_CONFIG_DIR: emptyLegacyDir }, () => {
        const resEmpty = migrateLegacyAppDirs({ env: emptyProtEnv });
        assert.equal(resEmpty.removedLegacyDirs.length, 0);
        assert.equal(fs.existsSync(emptyLegacyDir), true, 'empty protected legacy root must survive');
      });

      // Injected canonical config.json symlinking into legacy themes/ protects legacy themes/ from moving
      const linkCfgHome = path.join(root, 'link-cfg-home');
      fs.mkdirSync(linkCfgHome, { recursive: true });
      const linkCfgEnv = makeIsolatedHomeEnv(linkCfgHome);
      const linkLegacyThemes = path.join(getLegacyConfigDir({ env: linkCfgEnv }), 'themes');
      const linkCanonDir = getConfigDir({ env: linkCfgEnv });
      fs.mkdirSync(linkLegacyThemes, { recursive: true });
      fs.mkdirSync(linkCanonDir, { recursive: true });
      const linkedCfgTarget = path.join(linkLegacyThemes, 'linked-config.json');
      fs.writeFileSync(linkedCfgTarget, JSON.stringify({ theme: 'nord' }));
      let linkedInjCfg = false;
      try {
        fs.symlinkSync(linkedCfgTarget, path.join(linkCanonDir, 'config.json'));
        linkedInjCfg = true;
      } catch {
        // Symlinks may require privilege on Windows.
      }
      if (linkedInjCfg) {
        migrateLegacyAppDirs({ env: linkCfgEnv });
        assert.equal(fs.existsSync(linkedCfgTarget), true, 'legacy themes/ referenced by injected config.json symlink must not move');
      }

      // Config symlink traversing legacy themes/.. before reaching settings.json protects legacy themes/ from moving
      if (!IS_WIN) {
        const travHome = path.join(root, 'trav-cfg-home');
        fs.mkdirSync(travHome, { recursive: true });
        const travEnv = makeIsolatedHomeEnv(travHome);
        const travLegacyDir = getLegacyConfigDir({ env: travEnv });
        const travLegacyThemes = path.join(travLegacyDir, 'themes');
        const travCanonDir = getConfigDir({ env: travEnv });
        fs.mkdirSync(travLegacyThemes, { recursive: true });
        fs.mkdirSync(travCanonDir, { recursive: true });
        fs.writeFileSync(path.join(travLegacyDir, 'settings.json'), JSON.stringify({ theme: 'nord' }));
        fs.symlinkSync('../harness-manager/themes/../settings.json', path.join(travCanonDir, 'config.json'));
        migrateLegacyAppDirs({ env: travEnv });
        assert.equal(fs.existsSync(travLegacyThemes), true, 'legacy themes/ traversed before .. in config.json symlink must survive');
      }

      // saveConfig writes to isolated canonical config.json
      const saved = saveConfig({ theme: 'dracula' }, { env });
      assert.equal(saved.ok, true);
      assert.equal(saved.path, path.join(expectedCfgDir, 'config.json'));
      assert.equal(loadConfigReadOnly({ env }).theme, 'dracula');
      assert.equal(JSON.parse(fs.readFileSync(path.join(ambientCfg, 'config.json'), 'utf8')).theme, 'ambient-leak');
    });
  });
});

test('#1093: src/local-data.js threads env and refuses wiping isolated env home', () => {
  withTempDir('hm-1093-localdata-', (root) => {
    const ambientCfg = path.join(root, 'ambient-cfg');
    const ambientCache = path.join(root, 'ambient-cache');
    const isolatedHome = path.join(root, 'isolated-home');
    fs.mkdirSync(ambientCfg, { recursive: true });
    fs.mkdirSync(ambientCache, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true });
    fs.writeFileSync(path.join(ambientCache, 'version-cache.json'), '{"ambient":true}');

    const env = makeIsolatedHomeEnv(isolatedHome);
    const isoCfgDir = getConfigDir({ env });
    const isoCacheDir = getCacheDir({ env });
    const isoLegacyCacheDir = getLegacyCacheDir({ env });

    fs.mkdirSync(isoCfgDir, { recursive: true });
    fs.mkdirSync(isoCacheDir, { recursive: true });
    fs.mkdirSync(isoLegacyCacheDir, { recursive: true });
    fs.writeFileSync(path.join(isoCfgDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    fs.writeFileSync(path.join(isoCacheDir, 'version-cache.json'), '{"isolated":true}');
    fs.writeFileSync(path.join(isoLegacyCacheDir, 'version-cache.json'), '{"legacy":true}');

    withAmbientEnv({ HM_CONFIG_DIR: ambientCfg, HM_CACHE_DIR: ambientCache }, () => {
      const res = clearLocalCachesAndActivityLog({ env });
      assert.equal(res.ok, true);
      assert.equal(fs.existsSync(path.join(isoCacheDir, 'version-cache.json')), false);
      assert.equal(fs.existsSync(path.join(isoCfgDir, 'config.json')), true, 'config.json preserved');
      assert.equal(fs.existsSync(path.join(ambientCache, 'version-cache.json')), true, 'ambient cache untouched');
      assert.ok(
        res.legacyRemaining?.includes(path.join(isoLegacyCacheDir, 'version-cache.json')),
        'reports isolated legacy cache file'
      );

      // Refuses wiping isolated env home directory when HM_CONFIG_DIR === isolatedHome
      const unsafe = clearLocalCachesAndActivityLog({ env: { ...env, HM_CONFIG_DIR: isolatedHome } });
      assert.equal(unsafe.ok, false);
      assert.ok(unsafe.errors.some((e) => /home directory/i.test(e.error)));

      // Refuses recursive registry-cache deletion when injected home sits at <cacheDir>/registry-cache
      const trapCache = path.join(root, 'trap-cache');
      const trapHome = path.join(trapCache, 'registry-cache');
      const trapCfg = path.join(root, 'trap-cfg');
      fs.mkdirSync(trapHome, { recursive: true });
      fs.mkdirSync(trapCfg, { recursive: true });
      fs.writeFileSync(path.join(trapHome, 'keep.txt'), 'must-survive');
      const trapRes = clearLocalCachesAndActivityLog({
        env: { ...makeIsolatedHomeEnv(trapHome), HM_CONFIG_DIR: trapCfg, HM_CACHE_DIR: trapCache },
      });
      assert.equal(trapRes.ok, false);
      assert.ok(trapRes.errors.some((e) => /home directory/i.test(e.error)));
      assert.equal(fs.existsSync(path.join(trapHome, 'keep.txt')), true, 'injected home must survive refused wipe');

      // Refuses recursive registry-cache deletion overlapping a distinct HOME when USERPROFILE differs (e.g. Windows Git Bash)
      const distinctCache = path.join(root, 'distinct-home-cache');
      const distinctBashHome = path.join(distinctCache, 'registry-cache');
      const distinctProfile = path.join(root, 'distinct-profile');
      const distinctCfg = path.join(root, 'distinct-cfg');
      fs.mkdirSync(distinctBashHome, { recursive: true });
      fs.mkdirSync(distinctProfile, { recursive: true });
      fs.mkdirSync(distinctCfg, { recursive: true });
      fs.writeFileSync(path.join(distinctBashHome, 'keep.txt'), 'must-survive');
      const distinctRes = clearLocalCachesAndActivityLog({
        env: { USERPROFILE: distinctProfile, HOME: distinctBashHome, HM_CONFIG_DIR: distinctCfg, HM_CACHE_DIR: distinctCache },
      });
      assert.equal(distinctRes.ok, false);
      assert.ok(distinctRes.errors.some((e) => /home directory/i.test(e.error)));
      assert.equal(fs.existsSync(path.join(distinctBashHome, 'keep.txt')), true, 'distinct HOME must survive refused wipe');

      // Refuses recursive registry-cache deletion overlapping host HM_BACKUP_DIR even when env omits HM_BACKUP_DIR
      const sharedCache = path.join(root, 'shared-cache');
      const hostBackups = path.join(sharedCache, 'registry-cache', 'backups');
      fs.mkdirSync(hostBackups, { recursive: true });
      fs.writeFileSync(path.join(hostBackups, 'snap.json'), '{"host":true}');
      withAmbientEnv({ HM_BACKUP_DIR: hostBackups }, () => {
        const hostBackupRes = clearLocalCachesAndActivityLog({ cacheDir: sharedCache, env });
        assert.equal(hostBackupRes.ok, false);
        assert.ok(hostBackupRes.errors.some((e) => /backup directory/i.test(e.error)));
        assert.equal(fs.existsSync(path.join(hostBackups, 'snap.json')), true, 'host backups must survive');
      });

      // Reverse overlap: cache root equals host HM_BACKUP_DIR -> refuses deleting files/subdirs inside it
      const revBackupRoot = path.join(root, 'rev-host-backups');
      fs.mkdirSync(path.join(revBackupRoot, 'registry-cache'), { recursive: true });
      fs.writeFileSync(path.join(revBackupRoot, 'version-cache.json'), '{"keep":true}');
      fs.writeFileSync(path.join(revBackupRoot, 'registry-cache', 'keep.json'), '{"keep":true}');
      withAmbientEnv({ HM_BACKUP_DIR: revBackupRoot }, () => {
        const revRes = clearLocalCachesAndActivityLog({ cacheDir: revBackupRoot, env });
        assert.equal(revRes.ok, false);
        assert.ok(revRes.errors.some((e) => /backup directory/i.test(e.error)));
        assert.equal(fs.existsSync(path.join(revBackupRoot, 'version-cache.json')), true);
        assert.equal(fs.existsSync(path.join(revBackupRoot, 'registry-cache', 'keep.json')), true);
      });

      // Injected HM_BACKUP_DIR inside cacheDir/registry-cache is still protected even when caller overrides backupDir
      const overrideCache = path.join(root, 'override-backup-cache');
      const injBackupDir = path.join(overrideCache, 'registry-cache', 'backups');
      const otherBackupDir = path.join(root, 'other-backup');
      fs.mkdirSync(injBackupDir, { recursive: true });
      fs.mkdirSync(otherBackupDir, { recursive: true });
      fs.writeFileSync(path.join(injBackupDir, 'keep.json'), '{"keep":true}');
      const overrideRes = clearLocalCachesAndActivityLog({
        cacheDir: overrideCache,
        backupDir: otherBackupDir,
        env: { ...env, HM_BACKUP_DIR: injBackupDir },
      });
      assert.equal(overrideRes.ok, false);
      assert.ok(overrideRes.errors.some((e) => /backup directory/i.test(e.error)));
      assert.equal(fs.existsSync(path.join(injBackupDir, 'keep.json')), true, 'injected HM_BACKUP_DIR must survive backupDir override');

      // Refuses deleting custom theme file named version-cache.json when HM_CACHE_DIR points at host config themes/
      const themeHostCfg = path.join(root, 'theme-host-cfg');
      const themeDir = path.join(themeHostCfg, 'themes');
      fs.mkdirSync(themeDir, { recursive: true });
      fs.writeFileSync(path.join(themeDir, 'version-cache.json'), '{"theme":"custom"}');
      withAmbientEnv({ HM_CONFIG_DIR: themeHostCfg }, () => {
        const themeRes = clearLocalCachesAndActivityLog({ env: { ...env, HM_CACHE_DIR: themeDir } });
        assert.equal(themeRes.ok, false);
        assert.ok(themeRes.errors.some((e) => /themes directory/i.test(e.error)));
        assert.equal(fs.existsSync(path.join(themeDir, 'version-cache.json')), true, 'custom theme file must survive');
      });

      // Legacy harness-manager/themes is also protected when HM_CACHE_DIR targets it
      const legacyThemeDir = path.join(getLegacyConfigDir({ env }), 'themes');
      fs.mkdirSync(legacyThemeDir, { recursive: true });
      fs.writeFileSync(path.join(legacyThemeDir, 'version-cache.json'), '{"theme":"legacy"}');
      const legThemeRes = clearLocalCachesAndActivityLog({ env: { ...env, HM_CACHE_DIR: legacyThemeDir } });
      assert.equal(legThemeRes.ok, false);
      assert.ok(legThemeRes.errors.some((e) => /themes directory/i.test(e.error)));
      assert.equal(fs.existsSync(path.join(legacyThemeDir, 'version-cache.json')), true, 'legacy theme must survive');

      // Refuses recursive registry-cache deletion overlapping host config.json symlink chain
      const hostCfgLinkDir = path.join(root, 'host-cfg-link');
      const hostCfgCache = path.join(root, 'host-cfg-cache');
      const hostCfgTargetDir = path.join(hostCfgCache, 'registry-cache', 'nested');
      fs.mkdirSync(hostCfgLinkDir, { recursive: true });
      fs.mkdirSync(hostCfgTargetDir, { recursive: true });
      const realHostCfg = path.join(hostCfgTargetDir, 'real-config.json');
      fs.writeFileSync(realHostCfg, JSON.stringify({ remoteControlEnabled: false }));
      let linkedHostCfg = false;
      try {
        fs.symlinkSync(realHostCfg, path.join(hostCfgLinkDir, 'config.json'));
        linkedHostCfg = true;
      } catch {
        // Symlinks may require privilege on Windows; skip symlink-specific assertion if unavailable.
      }
      if (linkedHostCfg) {
        withAmbientEnv({ HM_CONFIG_DIR: hostCfgLinkDir }, () => {
          const hostCfgRes = clearLocalCachesAndActivityLog({ cacheDir: hostCfgCache, env });
          assert.equal(hostCfgRes.ok, false);
          assert.ok(hostCfgRes.errors.some((e) => /config\.json symlink chain/i.test(e.error)));
          assert.equal(fs.existsSync(realHostCfg), true, 'host config.json symlink target must survive');
        });
      }

      // Intermediate directory symlink inside registry-cache that keeps host config reachable is protected
      const midCache = path.join(root, 'mid-link-cache');
      const midRegCache = path.join(midCache, 'registry-cache');
      const midRealCfg = path.join(root, 'mid-real-cfg');
      const midHostCfgAlias = path.join(root, 'mid-host-cfg-alias');
      const midCacheLink = path.join(midRegCache, 'current');
      fs.mkdirSync(midRegCache, { recursive: true });
      fs.mkdirSync(midRealCfg, { recursive: true });
      fs.writeFileSync(path.join(midRealCfg, 'config.json'), JSON.stringify({ remoteControlEnabled: false }));
      let linkedMidChain = false;
      try {
        fs.symlinkSync(midRealCfg, midCacheLink, 'dir');
        fs.symlinkSync(midCacheLink, midHostCfgAlias, 'dir');
        linkedMidChain = true;
      } catch {
        // Symlinks may require privilege on Windows; skip symlink-specific assertion if unavailable.
      }
      if (linkedMidChain) {
        withAmbientEnv({ HM_CONFIG_DIR: midHostCfgAlias }, () => {
          const midRes = clearLocalCachesAndActivityLog({ cacheDir: midCache, env });
          assert.equal(midRes.ok, false);
          assert.ok(midRes.errors.some((e) => /config\.json symlink chain/i.test(e.error)));
          assert.equal(fs.existsSync(midCacheLink), true, 'intermediate directory symlink must survive');
        });
      }

      // Symlink traversing registry-cache/.. before reaching settings protects registry-cache from deletion
      if (!IS_WIN) {
        const dotDotCache = path.join(root, 'dotdot-cache');
        const dotDotReg = path.join(dotDotCache, 'registry-cache');
        const dotDotSettings = path.join(dotDotCache, 'settings');
        const dotDotLink = path.join(root, 'dotdot-host-cfg');
        fs.mkdirSync(dotDotReg, { recursive: true });
        fs.mkdirSync(dotDotSettings, { recursive: true });
        fs.writeFileSync(path.join(dotDotSettings, 'config.json'), JSON.stringify({ theme: 'nord' }));
        fs.symlinkSync(`${dotDotReg}/../settings`, dotDotLink, 'dir');
        withAmbientEnv({ HM_CONFIG_DIR: dotDotLink }, () => {
          const ddRes = clearLocalCachesAndActivityLog({ cacheDir: dotDotCache, env });
          assert.equal(ddRes.ok, false);
          assert.ok(ddRes.errors.some((e) => /config\.json symlink chain/i.test(e.error)));
          assert.equal(fs.existsSync(dotDotReg), true, 'traversed registry-cache before .. must survive');
        });

        // Relative config.json symlink resolved from physical parent (not alias parent) protects intermediate cache link
        const physData = path.join(root, 'phys-data');
        const physCfg = path.join(physData, 'cfg');
        const physRegCache = path.join(physData, 'registry-cache');
        const physOutside = path.join(root, 'phys-outside');
        const physAlias = path.join(root, 'phys-host-alias');
        fs.mkdirSync(physCfg, { recursive: true });
        fs.mkdirSync(physRegCache, { recursive: true });
        fs.mkdirSync(physOutside, { recursive: true });
        fs.writeFileSync(path.join(physOutside, 'settings.json'), JSON.stringify({ theme: 'nord' }));
        fs.symlinkSync(path.join(physOutside, 'settings.json'), path.join(physRegCache, 'current'));
        fs.symlinkSync('../registry-cache/current', path.join(physCfg, 'config.json'));
        fs.symlinkSync(physCfg, physAlias, 'dir');
        withAmbientEnv({ HM_CONFIG_DIR: physAlias }, () => {
          const physRes = clearLocalCachesAndActivityLog({ cacheDir: physData, env });
          assert.equal(physRes.ok, false);
          assert.ok(physRes.errors.some((e) => /config\.json symlink chain/i.test(e.error)));
          assert.equal(fs.existsSync(path.join(physRegCache, 'current')), true, 'intermediate link resolved from physical parent must survive');
        });
      }
    });
  });
});

test('#1093: captureReproBundle uses isolated env home/configDir and redacts distinct Windows HOME/USERPROFILE', async () => {
  await withTempDirAsync('hm-1093-repro-', async (root) => {
    const isolatedHome = path.join(root, 'iso-home');
    fs.mkdirSync(isolatedHome, { recursive: true });
    const env = makeIsolatedHomeEnv(isolatedHome);
    const outPath = path.join(root, 'bundle.hm-repro.json');
    let seenHome = null;
    let seenConfigDir = null;
    await captureReproBundle({
      outPath,
      singleFile: true,
      env,
      inventory: { harnesses: [], utilities: [], desktopApps: { apps: [] }, ecosystem: { mcpServers: [], skills: [] } },
      note: `path=${isolatedHome}/secret-dir`,
      discoverTargetsFn: async (opts) => {
        seenHome = opts.homeDir;
        seenConfigDir = opts.configDir;
        return { targets: [] };
      },
    });
    assert.equal(seenHome, isolatedHome);
    assert.equal(seenConfigDir, getConfigDir({ env }));
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.env.note, 'path=<HOME>/secret-dir', 'decoded note must redact isolated env homeDir');
  });

  // Distinct Windows HOME, USERPROFILE, and HOMEDRIVE+HOMEPATH are ALL redacted and marked forbidden
  const winCtx = createReproAnonymizer({
    platform: 'win32',
    homeDir: 'C:\\Users\\profile-user',
    env: {
      USERPROFILE: 'C:\\Users\\profile-user',
      HOME: 'D:\\git-bash-home\\alt-user',
      HOMEDRIVE: 'E:',
      HOMEPATH: '\\Users\\drive-user',
    },
  });
  const redacted = anonymizeReproText(
    'a=C:\\Users\\profile-user\\x b=D:\\git-bash-home\\alt-user\\y c=E:\\Users\\drive-user\\z ran as alt-user',
    winCtx
  );
  assert.equal(redacted, 'a=<HOME>\\x b=<HOME>\\y c=<HOME>\\z ran as <USER>');
  assert.ok(winCtx.forbiddenLiterals.some((f) => f.value === 'D:\\git-bash-home\\alt-user'));
  assert.ok(winCtx.forbiddenLiterals.some((f) => f.value === 'C:\\Users\\profile-user'));
  assert.ok(winCtx.forbiddenLiterals.some((f) => f.value === 'E:\\Users\\drive-user'));

  // Drive-root HOMEDRIVE=H: HOMEPATH=\ must NOT corrupt diagnostic words like "path:"
  const rootDriveCtx = createReproAnonymizer({
    platform: 'win32',
    homeDir: 'C:\\Users\\profile-user',
    env: { USERPROFILE: 'C:\\Users\\profile-user', HOMEDRIVE: 'H:', HOMEPATH: '\\' },
  });
  assert.equal(anonymizeReproText('Search path: D:/tools', rootDriveCtx), 'Search path: D:/tools');
});

test('#1093: repro, safety, inventory-cache, and troubleshoot sandboxes thread env', () => {
  withTempDir('hm-1093-callers-', (root) => {
    const ambientDir = path.join(root, 'ambient');
    const isolatedHome = path.join(root, 'isolated-home');
    fs.mkdirSync(ambientDir, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true });

    const env = makeIsolatedHomeEnv(isolatedHome);
    const expectedCfgDir = getConfigDir({ env });
    const expectedCacheDir = getCacheDir({ env });
    const expectedLegacyCfgDir = getLegacyConfigDir({ env });

    withAmbientEnv(
      {
        HM_CONFIG_DIR: ambientDir,
        HM_CACHE_DIR: ambientDir,
        XDG_CONFIG_HOME: ambientDir,
        XDG_CACHE_HOME: ambientDir,
        LOCALAPPDATA: ambientDir,
      },
      () => {
        // auto-sbom
        const sbomPaths = getLocalSbomPaths({ env });
        assert.equal(sbomPaths.configDir, path.resolve(expectedCfgDir));

        // inventory-cache path & injected PATH identity hashing
        assert.equal(getInventoryCachePath({ env }), path.join(expectedCfgDir, 'inventory-cache.json'));
        const envPathA = { ...env, PATH: '/opt/a/bin' };
        const envPathB = { ...env, PATH: '/opt/b/bin' };
        const saveRes = saveInventoryCache(
          {
            harnesses: [{ id: 'claude', installed: true }],
            utilities: [],
            desktopApps: [{ id: 'cursor', installed: true }],
          },
          { env: envPathA, fsOps: null }
        );
        assert.equal(saveRes.ok, true);
        const loadSame = loadInventoryCache({ env: envPathA });
        assert.equal(loadSame?.pathMatches, true);
        assert.ok(loadSame?.buckets.harnesses);
        const loadDiff = loadInventoryCache({ env: envPathB });
        assert.equal(loadDiff?.pathMatches, false, 'distinct injected PATH must invalidate PATH-dependent buckets');
        assert.equal(loadDiff?.buckets.harnesses, undefined);
        assert.ok(loadDiff?.buckets.desktopApps);

        // Whitespace-only PATH=' ' is preserved verbatim and distinct from PATH=''
        if (!IS_WIN) {
          saveInventoryCache(
            { harnesses: [{ id: 'claude', installed: true }], utilities: [], desktopApps: [{ id: 'cursor', installed: true }] },
            { env: { ...env, PATH: ' ' }, fsOps: null }
          );
          assert.equal(loadInventoryCache({ env: { ...env, PATH: ' ' } })?.pathMatches, true);
          assert.equal(loadInventoryCache({ env: { ...env, PATH: '' } })?.pathMatches, false);
        }

        // platform: 'win32' hashes case-insensitive Path even on POSIX hosts, respecting lexicographic key order
        saveInventoryCache(
          { harnesses: [{ id: 'claude', installed: true }], utilities: [], desktopApps: [{ id: 'cursor', installed: true }] },
          { env: { ...env, path: 'C:\\Lower', Path: 'C:\\UpperA' }, platform: 'win32', fsOps: null }
        );
        assert.equal(
          loadInventoryCache({ env: { ...env, path: 'C:\\Lower', Path: 'C:\\UpperA' }, platform: 'win32' })?.pathMatches,
          true
        );
        assert.equal(
          loadInventoryCache({ env: { ...env, path: 'C:\\Lower', Path: 'C:\\UpperB' }, platform: 'win32' })?.pathMatches,
          false
        );
        assert.equal(
          loadInventoryCache({ env: { ...env, path: 'C:\\LowerChanged', Path: 'C:\\UpperA' }, platform: 'win32' })?.pathMatches,
          false
        );

        // cli/safety findPendingLegacyBackupDir
        const legacyBackups = path.join(expectedLegacyCfgDir, 'backups');
        fs.mkdirSync(legacyBackups, { recursive: true });
        assert.equal(findPendingLegacyBackupDir(env), legacyBackups);

        // troubleshoot-session root & discovery
        const sessionsRoot = resolveTroubleshootSessionsRoot({ env });
        // The session root is canonical. On Windows, TEMP can contain an 8.3 alias like RUNNER~1.
        assert.equal(sessionsRoot, fs.realpathSync.native(path.join(expectedCacheDir, 'troubleshoot-sessions')));
        const created = createTroubleshootSession({ env, bundle: 'diag', originCwd: root });
        const discovered = discoverTroubleshootSession({ env, cwd: created.sessionDir });
        assert.equal(discovered.active, true);
        assert.equal(discovered.source, 'cwd');

        // tui/troubleshoot-return launch plan
        let seenCacheDir = null;
        const plan = prepareTroubleshootSessionLaunch({
          agent: { id: 'claude', argsBuilder: () => [] },
          bundle: 'diag',
          shortPrompt: 'help',
          copied: true,
          state: { appVersion: '2.16.0', config: {} },
          env,
          createSession: (opts) => {
            seenCacheDir = opts.cacheDir;
            return createTroubleshootSession({ ...opts, baseDir: sessionsRoot });
          },
        });
        assert.equal(seenCacheDir, expectedCacheDir);
        assert.equal(plan.splitPaneEnv?.HM_CACHE_DIR, expectedCacheDir);

        // Explicit troubleshootContext.cacheDir takes precedence for BOTH createSession and splitPaneEnv.HM_CACHE_DIR
        const explicitCtxCache = path.join(root, 'explicit-ctx-cache');
        fs.mkdirSync(explicitCtxCache, { recursive: true });
        let seenExplicitCacheDir = null;
        const explicitPlan = prepareTroubleshootSessionLaunch({
          agent: { id: 'claude', argsBuilder: () => [] },
          bundle: 'diag',
          shortPrompt: 'help',
          copied: true,
          troubleshootContext: { cacheDir: explicitCtxCache },
          state: { appVersion: '2.16.0', config: {} },
          env,
          createSession: (opts) => {
            seenExplicitCacheDir = opts.cacheDir;
            return createTroubleshootSession({ ...opts, baseDir: sessionsRoot });
          },
        });
        assert.equal(seenExplicitCacheDir, path.resolve(explicitCtxCache));
        assert.equal(explicitPlan.splitPaneEnv?.HM_CACHE_DIR, path.resolve(explicitCtxCache));

        // Relative XDG_CACHE_HOME resolves to an absolute HM_CACHE_DIR before child handoff
        if (!IS_WIN) {
          const relPlan = prepareTroubleshootSessionLaunch({
            agent: { id: 'claude', argsBuilder: () => [] },
            bundle: 'diag',
            shortPrompt: 'help',
            copied: true,
            state: { appVersion: '2.16.0', config: {} },
            env: { HOME: isolatedHome, XDG_CACHE_HOME: './rel-xdg-cache' },
            createSession: (opts) => createTroubleshootSession({ ...opts, baseDir: sessionsRoot }),
          });
          assert.equal(path.isAbsolute(relPlan.splitPaneEnv?.HM_CACHE_DIR || ''), true);
          assert.equal(relPlan.splitPaneEnv?.HM_CACHE_DIR, path.resolve('./rel-xdg-cache', 'harness-mgr'));
        }
      }
    );
  });
});
