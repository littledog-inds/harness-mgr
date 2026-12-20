import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const IS_WIN = process.platform === 'win32';

import * as platform from '../../src/platform.js';
import { addDirToUserPath } from '../../src/updater.js';
import { loadConfig, saveConfigSafe, getConfigPath } from '../../src/config.js';
import { isSafePurgeDir } from '../../src/cli/config.js';
import { createBackupSnapshot, diffBackupSnapshot, restoreBackupSnapshot, remapLegacyConfigEntryPath, getBackupSnapshot } from '../../src/backup.js';
import { readCachedRemoteRegistry, writeCachedRemoteRegistry, getRegistryCacheFilePath, loadBundledRegistry } from '../../src/registry.js';
import { checkConfigSecurity } from '../../src/doctor.js';
import { HM_GITHUB_REPO as SHARED_GITHUB_REPO, DEFAULT_REGISTRY_URL } from '../../src/cli/shared.js';
import {
  HM_GITHUB_REPO as SELF_UPDATE_GITHUB_REPO,
  HM_RELEASES_URL,
  detectInstallMode,
} from '../../src/self-update.js';
import { GITHUB_REPO as BUG_REPORT_GITHUB_REPO, GITHUB_ISSUES_NEW_URL } from '../../src/tui/bug-report.js';
import { rmTemp } from '../helpers/rm-temp.js';

function withTempDir(prefix, fn) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(raw) : fs.realpathSync(raw);
  try {
    return fn(dir);
  } finally {
    rmTemp(dir);
  }
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function withIsolatedEnv(overrides, fn) {
  const keys = ['LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR'];
  const saved = {};
  for (const k of keys) {
    saved[k] = process.env[k];
  }
  try {
    for (const k of keys) {
      if (Object.hasOwn(overrides, k)) {
        if (overrides[k] === undefined || overrides[k] === null) {
          delete process.env[k];
        } else {
          process.env[k] = overrides[k];
        }
      }
    }
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function createEnvSandbox(root) {
  const localAppData = path.join(root, 'localappdata');
  const xdgConfig = path.join(root, 'xdg-config');
  const xdgCache = path.join(root, 'xdg-cache');
  const xdgData = path.join(root, 'xdg-data');
  for (const d of [localAppData, xdgConfig, xdgCache, xdgData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return {
    localAppData,
    xdgConfig,
    xdgCache,
    xdgData,
    env: {
      LOCALAPPDATA: localAppData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_DATA_HOME: xdgData,
      HM_CONFIG_DIR: undefined,
      HM_BACKUP_DIR: undefined,
    },
    legacyConfigDir: IS_WIN ? path.join(localAppData, 'harness-manager') : path.join(xdgConfig, 'harness-manager'),
    targetConfigDir: IS_WIN ? path.join(localAppData, 'harness-mgr') : path.join(xdgConfig, 'harness-mgr'),
    legacyCacheDir: IS_WIN ? path.join(localAppData, 'harness-manager') : path.join(xdgCache, 'harness-manager'),
    targetCacheDir: IS_WIN ? path.join(localAppData, 'harness-mgr') : path.join(xdgCache, 'harness-mgr'),
  };
}

function trySymlinkSync(target, linkPath, type = 'file') {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

function findPowerShellExe() {
  if (!IS_WIN) return null;
  for (const candidate of ['pwsh.exe', 'powershell.exe']) {
    const res = spawnSync(candidate, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (!res.error && res.status === 0) return candidate;
  }
  return null;
}

function findBashExe() {
  if (IS_WIN) return null;
  for (const candidate of ['/bin/bash', '/usr/bin/bash', 'bash']) {
    const res = spawnSync(candidate, ['--version'], { encoding: 'utf8', shell: false });
    if (!res.error && res.status === 0) return candidate;
  }
  return null;
}

test('#207: platform dir constants and canonical/legacy getters return harness-mgr and harness-manager', () => {
  assert.equal(platform.APP_DIR_NAME, 'harness-mgr');
  assert.equal(platform.LEGACY_APP_DIR_NAME, 'harness-manager');
  assert.equal(typeof platform.getLegacyConfigDir, 'function');
  assert.equal(typeof platform.getLegacyCacheDir, 'function');
  assert.equal(typeof platform.migrateLegacyAppDirs, 'function');

  withTempDir('hm-207-dirs-', (root) => {
    const sb = createEnvSandbox(root);
    withIsolatedEnv(sb.env, () => {
      assert.equal(platform.getConfigDir(), sb.targetConfigDir);
      assert.equal(platform.getCacheDir(), sb.targetCacheDir);
      assert.equal(platform.getLegacyConfigDir(), sb.legacyConfigDir);
      assert.equal(platform.getLegacyCacheDir(), sb.legacyCacheDir);
      assert.equal(getConfigPath(), path.join(sb.targetConfigDir, 'config.json'));
    });
  });
});

test('#207: migrateLegacyAppDirs migrates all owned files/dirs non-destructively and never touches unrelated registry/', () => {
  withTempDir('hm-207-full-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord', viewMode: 'full' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'custom.json'), JSON.stringify({ id: 'custom', name: 'Custom' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'backups', 'snapshots', 'snap.json'), '{"ok":true}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'version-cache.json'), '{"claude":"1.0.0"}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'self-update-cache.json'), '{"latestVersion":"2.7.0"}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'wsl-cache.json'), '{"distros":[]}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'registry-cache.json'), '{"entries":[]}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'registry-cache', 'abc.json'), '{"cached":true}');
    // Unrelated user directory named `registry/` must NEVER be migrated (#207 H6)
    const unrelatedReg = writeFileEnsure(path.join(sb.legacyCacheDir, 'registry', 'unrelated.json'), '{"user":true}');

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(res.migrated, true);
      assert.equal(res.errors.length, 0);

      assert.equal(JSON.parse(fs.readFileSync(path.join(sb.targetConfigDir, 'config.json'), 'utf8')).theme, 'nord');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'custom.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', 'snapshots', 'snap.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'version-cache.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'self-update-cache.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'wsl-cache.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'registry-cache.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'registry-cache', 'abc.json')), true);

      // Non-destructive file copy: legacy config.json retained safely so concurrent pre-upgrade hm never loses saves (#207 H5)
      assert.equal(fs.existsSync(path.join(sb.legacyConfigDir, 'config.json')), true, 'legacy config.json retained non-destructively');
      // Unrelated registry/ must remain untouched (#207 H6)
      assert.equal(fs.existsSync(unrelatedReg), true, 'unrelated registry/ must never be moved');
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'registry')), false);

      // No leftover temp files in target dir
      const targetNames = fs.readdirSync(sb.targetConfigDir);
      assert.equal(targetNames.some((n) => n.startsWith('.hm-migrate-')), false);

      // Second call in same sandbox is O(1) alreadyChecked no-op
      const res2 = platform.migrateLegacyAppDirs();
      assert.equal(res2.migrated, false);
      assert.equal(res2.alreadyChecked, true);
    });
  });

  // When legacy dir only contains owned directories (e.g. themes/) and becomes completely empty after move, rmdirSync removes it
  withTempDir('hm-207-empty-rmdir-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'only.json'), '{"id":"only"}');
    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(res.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'only.json')), true);
      assert.equal(fs.existsSync(sb.legacyConfigDir), false, 'completely emptied legacy dir should be removed via rmdirSync');
    });
  });
});

test('#207: Windows/shared legacy dir preserves app/ and unknown user files during migration', () => {
  withTempDir('hm-207-preserve-app-', (root) => {
    const sb = createEnvSandbox(root);
    const appEntry = writeFileEnsure(path.join(sb.legacyConfigDir, 'app', 'bin', 'hm.js'), '// live app');
    const userNote = writeFileEnsure(path.join(sb.legacyConfigDir, 'notes.txt'), 'keep me');
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'mine.json'), '{"id":"mine"}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'version-cache.json'), '{"v":1}');

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(res.migrated, true);
      assert.equal(res.errors.length, 0);

      // Owned files copied & owned dirs moved
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'config.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'mine.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'version-cache.json')), true);
      assert.equal(fs.existsSync(path.join(sb.legacyConfigDir, 'themes')), false);

      // app/ and unknown user files MUST remain untouched inside legacy dir
      assert.equal(fs.existsSync(appEntry), true, 'legacy app/bin/hm.js must remain untouched');
      assert.equal(fs.existsSync(userNote), true, 'unknown user file must remain untouched');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'app')), false, 'app/ must never be moved into harness-mgr');
      assert.equal(fs.existsSync(sb.legacyConfigDir), true, 'non-empty legacy dir must stay intact');
    });
  });
});

test('#207: partial-both migration never overwrites existing entries in harness-mgr', () => {
  withTempDir('hm-207-partial-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'legacy.json'), '{"id":"legacy"}');
    writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'tokyo-night' }));

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(res.migrated, true);
      // Existing target config.json must NOT be overwritten
      assert.equal(JSON.parse(fs.readFileSync(path.join(sb.targetConfigDir, 'config.json'), 'utf8')).theme, 'tokyo-night');
      // Legacy config.json stays untouched because target already existed
      assert.equal(JSON.parse(fs.readFileSync(path.join(sb.legacyConfigDir, 'config.json'), 'utf8')).theme, 'nord');
      // Missing themes/ dir moved cleanly
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'legacy.json')), true);
      assert.equal(fs.existsSync(sb.legacyConfigDir), true, 'legacy dir still has unmoved config.json');
    });
  });
});

test('#207: sandbox swap migrates each isolated sandbox independently and HM_CONFIG_DIR skips auto-migration', () => {
  withTempDir('hm-207-sandbox-', (root) => {
    const sb1 = createEnvSandbox(path.join(root, 'sb1'));
    const sb2 = createEnvSandbox(path.join(root, 'sb2'));
    const sb3 = createEnvSandbox(path.join(root, 'sb3'));
    writeFileEnsure(path.join(sb1.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    writeFileEnsure(path.join(sb2.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }));
    writeFileEnsure(path.join(sb3.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'gruvbox-dark' }));

    withIsolatedEnv(sb1.env, () => {
      const cfg1 = loadConfig();
      assert.equal(cfg1.theme, 'nord');
      assert.equal(fs.existsSync(path.join(sb1.targetConfigDir, 'config.json')), true);
    });

    withIsolatedEnv(sb2.env, () => {
      const cfg2 = loadConfig();
      assert.equal(cfg2.theme, 'dracula');
      assert.equal(fs.existsSync(path.join(sb2.targetConfigDir, 'config.json')), true);
    });

    const explicitDir = path.join(root, 'explicit-cfg', 'harness-mgr');
    writeFileEnsure(path.join(explicitDir, 'config.json'), JSON.stringify({ theme: 'copper-slate' }));
    withIsolatedEnv({ ...sb3.env, HM_CONFIG_DIR: explicitDir }, () => {
      const cfg3 = loadConfig();
      assert.equal(cfg3.theme, 'copper-slate');
      assert.equal(
        fs.existsSync(path.join(sb3.targetConfigDir, 'config.json')),
        false,
        'HM_CONFIG_DIR must skip automatic migration'
      );
      assert.equal(
        fs.existsSync(path.join(sb3.legacyConfigDir, 'config.json')),
        true,
        'legacy dir must remain untouched when HM_CONFIG_DIR is explicitly set'
      );
    });
  });
});

test('#207: migration rejects symlinks for parent dir, target dir, and entries', () => {
  withTempDir('hm-207-symlinks-', (root) => {
    const outsideDir = path.join(root, 'outside');
    const outsideSecret = writeFileEnsure(path.join(outsideDir, 'secret.json'), JSON.stringify({ theme: 'evil' }));
    const outsideThemes = path.join(outsideDir, 'themes-real');
    writeFileEnsure(path.join(outsideThemes, 'x.json'), '{}');

    // Case A: symlinked entries inside legacy dir
    const sb1 = createEnvSandbox(path.join(root, 'sb1'));
    fs.mkdirSync(sb1.legacyConfigDir, { recursive: true });
    const fileLinkOk = trySymlinkSync(outsideSecret, path.join(sb1.legacyConfigDir, 'config.json'), 'file');
    const dirLinkOk = trySymlinkSync(outsideThemes, path.join(sb1.legacyConfigDir, 'themes'), 'dir');

    if (fileLinkOk || dirLinkOk) {
      withIsolatedEnv(sb1.env, () => {
        const res = platform.migrateLegacyAppDirs();
        assert.equal(res.migrated, false);
        assert.equal(fs.existsSync(path.join(sb1.targetConfigDir, 'config.json')), false, 'symlinked config.json must not be migrated');
        assert.equal(fs.existsSync(path.join(sb1.targetConfigDir, 'themes')), false, 'symlinked themes/ must not be migrated');
        assert.equal(fs.existsSync(outsideSecret), true, 'symlink target must remain intact');
        // Fallback read in loadConfig must also refuse symlinked legacy config.json
        const cfg = loadConfig();
        assert.notEqual(cfg.theme, 'evil', 'loadConfig fallback must not follow symlinked legacy config.json');
      });
    }

    // Case B: symlinked legacy parent dir
    const sb2 = createEnvSandbox(path.join(root, 'sb2'));
    const realLegacy = path.join(root, 'real-legacy');
    writeFileEnsure(path.join(realLegacy, 'config.json'), JSON.stringify({ theme: 'nord' }));
    const parentLinkOk = trySymlinkSync(realLegacy, sb2.legacyConfigDir, 'dir');
    if (parentLinkOk) {
      withIsolatedEnv(sb2.env, () => {
        const res = platform.migrateLegacyAppDirs();
        assert.equal(res.migrated, false);
        assert.equal(fs.existsSync(path.join(sb2.targetConfigDir, 'config.json')), false, 'symlinked legacy parent must not be migrated');
        assert.equal(fs.existsSync(path.join(realLegacy, 'config.json')), true, 'target of symlinked legacy parent must stay untouched');
      });
    }

    // Case C: symlinked target dir
    const sb3 = createEnvSandbox(path.join(root, 'sb3'));
    writeFileEnsure(path.join(sb3.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    const targetSink = path.join(root, 'target-sink');
    fs.mkdirSync(targetSink, { recursive: true });
    const targetLinkOk = trySymlinkSync(targetSink, sb3.targetConfigDir, 'dir');
    if (targetLinkOk) {
      withIsolatedEnv(sb3.env, () => {
        const res = platform.migrateLegacyAppDirs();
        assert.equal(res.migrated, false);
        assert.equal(fs.existsSync(path.join(targetSink, 'config.json')), false, 'must never write into symlinked target dir');
        assert.equal(fs.existsSync(path.join(sb3.legacyConfigDir, 'config.json')), true);
      });
    }
  });
});

test('#207: migration failure (EACCES/EROFS) never throws and loadConfig falls back to reading legacy config.json read-only', () => {
  withTempDir('hm-207-ro-fallback-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'gruvbox-dark', density: 'compact' }));

    // 1. Direct migrateLegacyAppDirs with injected EROFS fsOps never throws
    withIsolatedEnv(sb.env, () => {
      const roFs = {
        ...fs,
        mkdirSync() {
          const err = new Error('EROFS: read-only file system');
          err.code = 'EROFS';
          throw err;
        },
      };
      const res = platform.migrateLegacyAppDirs({ fs: roFs, force: true });
      assert.equal(res.migrated, false);
      assert.ok(res.errors.length > 0, 'expected EROFS error recorded without throwing');
      assert.equal(fs.existsSync(path.join(sb.legacyConfigDir, 'config.json')), true, 'legacy config.json must stay intact');
    });

    // 2. When target dir is blocked by a non-directory file (simulating uncreatable target on all OSes including Windows),
    // loadConfig() must NOT throw and must fall back to reading legacy config.json read-only.
    const sb2 = createEnvSandbox(path.join(root, 'blocked-target'));
    writeFileEnsure(path.join(sb2.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula', viewMode: 'full' }));
    writeFileEnsure(sb2.targetConfigDir, 'blocking file');

    withIsolatedEnv(sb2.env, () => {
      const cfg = loadConfig();
      assert.equal(cfg.theme, 'dracula');
      assert.equal(cfg.viewMode, 'full');
      assert.equal(fs.existsSync(path.join(sb2.legacyConfigDir, 'config.json')), true, 'legacy config.json remains untouched');
    });
  });
});

test('#207: isSafePurgeDir and hm config purge clean BOTH harness-mgr and harness-manager while preserving app/', () => {
  assert.equal(isSafePurgeDir(path.join(os.tmpdir(), 'x', 'harness-mgr')), true);
  assert.equal(isSafePurgeDir(path.join(os.tmpdir(), 'x', 'harness-manager')), true);
  assert.equal(isSafePurgeDir(path.join(os.tmpdir(), 'x', 'other-app')), false);
  assert.equal(isSafePurgeDir(os.homedir()), false);

  withTempDir('hm-207-purge-', (root) => {
    const sb = createEnvSandbox(root);
    // Populate BOTH canonical harness-mgr AND legacy harness-manager, plus app/ and unknown file
    const canonicalCfg = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    const canonicalTheme = writeFileEnsure(path.join(sb.targetConfigDir, 'themes', 't1.json'), '{}');
    const canonicalCache = writeFileEnsure(path.join(sb.targetCacheDir, 'version-cache.json'), '{}');
    const legacyCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }));
    const legacyCache = writeFileEnsure(path.join(sb.legacyCacheDir, 'self-update-cache.json'), '{}');
    const legacyApp = writeFileEnsure(path.join(sb.legacyConfigDir, 'app', 'bin', 'hm.js'), '// app');
    const canonicalApp = writeFileEnsure(path.join(sb.targetConfigDir, 'app', 'bin', 'hm.js'), '// app');
    const userKeep = writeFileEnsure(path.join(sb.legacyConfigDir, 'custom.txt'), 'keep');
    const unrelatedRegistry = writeFileEnsure(path.join(sb.targetCacheDir, 'registry', 'keep.json'), '{"user":true}');

    const childEnv = {
      ...process.env,
      LOCALAPPDATA: sb.localAppData,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      XDG_DATA_HOME: sb.xdgData,
      NO_COLOR: '1',
    };
    delete childEnv.HM_CONFIG_DIR;
    delete childEnv.HM_BACKUP_DIR;

    const run = spawnSync(process.execPath, [BIN_PATH, 'config', 'purge', '--yes', '--json'], {
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `hm config purge failed:\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    const payload = JSON.parse(run.stdout);
    assert.equal(payload.ok, true);

    assert.equal(fs.existsSync(canonicalCfg), false, 'canonical config.json purged');
    assert.equal(fs.existsSync(canonicalTheme), false, 'canonical themes purged');
    assert.equal(fs.existsSync(canonicalCache), false, 'canonical cache purged');
    assert.equal(fs.existsSync(legacyCfg), false, 'legacy config.json purged');
    assert.equal(fs.existsSync(legacyCache), false, 'legacy cache purged');
    assert.equal(fs.existsSync(legacyApp), true, 'legacy app/bin/hm.js must survive purge');
    assert.equal(fs.existsSync(canonicalApp), true, 'canonical app/bin/hm.js must survive purge');
    assert.equal(fs.existsSync(userKeep), true, 'unknown user file must survive purge');
    assert.equal(fs.existsSync(unrelatedRegistry), true, 'unrelated registry/ dir must survive purge (#207 H6)');
  });
});

test('#207: backup allowed roots include getLegacyConfigDir() when present and doctor checks both config paths', () => {
  withTempDir('hm-207-backup-doctor-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));

    withIsolatedEnv(sb.env, () => {
      const snap = createBackupSnapshot({
        trigger: 'manual',
        targets: [legacyCfg],
        configDir: sb.targetConfigDir,
      });
      assert.equal(snap.ok, true, snap.error || 'Expected backup of legacy config.json to be allowed');
      assert.equal(snap.snapshot.entries.length, 1);
    });

    // Doctor auth-permission check inspects both harness-mgr/config.json and harness-manager/config.json
    const homeDir = path.join(root, 'fake-home');
    const newCfg = path.join(homeDir, '.config', 'harness-mgr', 'config.json');
    const oldCfg = path.join(homeDir, '.config', 'harness-manager', 'config.json');
    const secRes = checkConfigSecurity({
      platform: 'linux',
      homeDir,
      cwd: null,
      xdgConfigHome: path.join(homeDir, '.config'),
      xdgDataHome: path.join(homeDir, '.local', 'share'),
      lstatSync(p) {
        if (p === newCfg || p === oldCfg) {
          return { isSymbolicLink: () => false, isFile: () => true, mode: 0o100644 };
        }
        const e = new Error('ENOENT');
        e.code = 'ENOENT';
        throw e;
      },
    });
    const paths = (secRes.authPerms || []).map((f) => f.path || f.filePath);
    assert.ok(paths.includes(newCfg), 'doctor must check harness-mgr/config.json');
    assert.ok(paths.includes(oldCfg), 'doctor must also check legacy harness-manager/config.json');
  });
});

test('#207: self-update and repo constants align on littledog-inds/harness-mgr with legacy marker & provenance compat', () => {
  assert.equal(SHARED_GITHUB_REPO, 'littledog-inds/harness-mgr');
  assert.equal(SELF_UPDATE_GITHUB_REPO, 'littledog-inds/harness-mgr');
  assert.equal(BUG_REPORT_GITHUB_REPO, 'littledog-inds/harness-mgr');
  assert.equal(HM_RELEASES_URL, 'https://github.com/littledog-inds/harness-mgr/releases/latest');
  assert.equal(DEFAULT_REGISTRY_URL, 'https://raw.githubusercontent.com/littledog-inds/harness-mgr/main/catalog/registry.json');
  assert.equal(GITHUB_ISSUES_NEW_URL, 'https://github.com/littledog-inds/harness-mgr/issues/new');

  withTempDir('hm-207-self-update-', (root) => {
    // New marker: harness-mgr-installer
    const newRel = path.join(root, 'rel-new');
    writeFileEnsure(path.join(newRel, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.7.0' }));
    writeFileEnsure(
      path.join(newRel, '.hm-installer-release.json'),
      JSON.stringify({ managedBy: 'harness-mgr-installer', mode: 'release', version: 'v2.7.0' })
    );
    assert.equal(detectInstallMode(newRel).mode, 'release');

    // Legacy marker: harness-manager-installer
    const oldRel = path.join(root, 'rel-old');
    writeFileEnsure(path.join(oldRel, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.1' }));
    writeFileEnsure(
      path.join(oldRel, '.hm-installer-release.json'),
      JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.6.1' })
    );
    assert.equal(detectInstallMode(oldRel).mode, 'release');

    // GitHub-tarball npm provenance: new harness-mgr URL
    const npmNew = path.join(root, 'global-new', 'node_modules', 'harness-mgr');
    writeFileEnsure(
      path.join(npmNew, 'package.json'),
      JSON.stringify({
        name: 'harness-mgr',
        version: '2.7.0',
        _resolved: 'https://github.com/littledog-inds/harness-mgr/archive/refs/tags/v2.7.0.tar.gz',
      })
    );
    assert.deepEqual(
      { mode: detectInstallMode(npmNew).mode, npmSource: detectInstallMode(npmNew).npmSource },
      { mode: 'npm', npmSource: 'github-tarball' }
    );

    // GitHub-tarball npm provenance: legacy harness-manager URL
    const npmOld = path.join(root, 'global-old', 'node_modules', 'harness-mgr');
    writeFileEnsure(
      path.join(npmOld, 'package.json'),
      JSON.stringify({
        name: 'harness-mgr',
        version: '2.6.1',
        _from: 'github:ookla-ariel-ride/harness-manager#v2.6.1',
      })
    );
    assert.deepEqual(
      { mode: detectInstallMode(npmOld).mode, npmSource: detectInstallMode(npmOld).npmSource },
      { mode: 'npm', npmSource: 'github-tarball' }
    );

    // GitHub-tarball npm provenance: previous-owner https archive URLs (#597)
    for (const repo of ['harness-manager', 'harness-mgr']) {
      const dir = path.join(root, `global-https-${repo}`, 'node_modules', 'harness-mgr');
      writeFileEnsure(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: 'harness-mgr',
          version: '2.6.1',
          _resolved: `https://github.com/ookla-ariel-ride/${repo}/archive/refs/tags/v2.6.1.tar.gz`,
        })
      );
      assert.equal(detectInstallMode(dir).npmSource, 'github-tarball', repo);
    }
  });
});

test('#207: package.json, WinGet manifests, and installers use harness-mgr with legacy upgrade compatibility', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'harness-mgr');
  assert.equal(pkg.repository?.url, 'git+https://github.com/littledog-inds/harness-mgr.git');
  assert.equal(pkg.homepage, 'https://github.com/littledog-inds/harness-mgr#readme');
  assert.equal(pkg.bugs?.url, 'https://github.com/littledog-inds/harness-mgr/issues');

  const wingetInstaller = fs.readFileSync(
    path.join(REPO_ROOT, 'packaging', 'winget', 'manifests', 'LittleDogInds.HarnessManager.installer.yaml'),
    'utf8'
  );
  const wingetLocale = fs.readFileSync(
    path.join(REPO_ROOT, 'packaging', 'winget', 'manifests', 'LittleDogInds.HarnessManager.locale.en-US.yaml'),
    'utf8'
  );
  const installerUrls = [...wingetInstaller.matchAll(/^\s*InstallerUrl:\s*(\S+)/gm)].map((m) => new URL(m[1]));
  assert.ok(installerUrls.length >= 2, 'Expected win-x64 and win-arm64 InstallerUrl entries');
  for (const u of installerUrls) {
    assert.equal(u.origin, 'https://github.com');
    assert.ok(u.pathname.startsWith('/littledog-inds/harness-mgr/releases/download/'));
    assert.ok(path.posix.basename(u.pathname).startsWith('harness-mgr-v'));
  }
  assert.ok(!wingetInstaller.includes('harness-manager'));
  const localePackageUrlMatch = wingetLocale.match(/^\s*PackageUrl:\s*(\S+)/m);
  assert.ok(localePackageUrlMatch, 'Expected PackageUrl in WinGet locale manifest');
  const localeUrl = new URL(localePackageUrlMatch[1]);
  assert.equal(localeUrl.origin, 'https://github.com');
  assert.equal(localeUrl.pathname, '/littledog-inds/harness-mgr');
  assert.ok(!wingetLocale.includes('ookla-ariel-ride/harness-manager'));

  const shSrc = fs.readFileSync(INSTALL_SH, 'utf8');
  const ps1Src = fs.readFileSync(INSTALL_PS1, 'utf8');

  assert.ok(shSrc.includes('readonly REPO_SLUG="littledog-inds/harness-mgr"'));
  assert.ok(shSrc.includes('harness-mgr/app'));
  assert.ok(shSrc.includes('harness-mgr-installer'));
  assert.ok(shSrc.includes('harness-manager-installer'));
  assert.ok(shSrc.includes('harness-mgr-shim'));
  assert.ok(shSrc.includes('harness-manager-shim'));

  assert.ok(ps1Src.includes("$Script:RepoSlug = 'littledog-inds/harness-mgr'"));
  assert.ok(ps1Src.includes('harness-mgr\\app'));
  assert.ok(ps1Src.includes("'harness-mgr-installer'"));
  assert.ok(ps1Src.includes("'harness-manager-installer'"));
  assert.ok(ps1Src.includes("'harness-mgr-shim'"));
  assert.ok(ps1Src.includes("'harness-manager-shim'"));
});

test('#207: install.ps1 helpers accept new & legacy markers/URLs and safely clean up verified legacy app dir', (t) => {
  const psExe = findPowerShellExe();
  if (!psExe) {
    t.skip('PowerShell unavailable on non-Windows host');
    return;
  }

  withTempDir('hm-207-ps1-helpers-', (root) => {
    const ps1Src = fs.readFileSync(INSTALL_PS1, 'utf8');
    // Load install.ps1 functions by cutting off main execution after the last function definition
    const mainIdx = ps1Src.indexOf('# --- Main ---');
    assert.ok(mainIdx > 0, 'Could not locate main execution guard in install.ps1');
    const preMain = ps1Src.slice(0, mainIdx);
    // Strip top-level param(...) block so it can be dot-sourced cleanly
    const afterParam = preMain.replace(/\[CmdletBinding\(\)\][\s\S]*?\)\r?\n/, '');
    const libPath = path.join(root, 'install-lib.ps1');
    fs.writeFileSync(libPath, afterParam, 'utf8');

    const testDriver = path.join(root, 'driver.ps1');
    const driverScript = `
$ErrorActionPreference = 'Stop'
. '${libPath.replace(/'/g, "''")}'
$root = '${root.replace(/'/g, "''")}'

# 1. Repo URL checks accept both harness-mgr and legacy harness-manager
foreach ($u in @(
  'https://github.com/littledog-inds/harness-mgr',
  'https://github.com/littledog-inds/harness-mgr.git',
  'git@github.com:littledog-inds/harness-mgr.git',
  'https://github.com/ookla-ariel-ride/harness-mgr',
  'https://github.com/ookla-ariel-ride/harness-mgr.git',
  'git@github.com:ookla-ariel-ride/harness-mgr.git',
  'https://github.com/ookla-ariel-ride/harness-manager',
  'https://github.com/ookla-ariel-ride/harness-manager.git',
  'ssh://git@github.com/ookla-ariel-ride/harness-manager.git'
)) {
  if (-not (Test-HarnessManagerRemoteUrl -RemoteUrl $u)) { throw "Expected valid remote URL: $u" }
}
if (Test-HarnessManagerRemoteUrl -RemoteUrl 'https://github.com/other/harness-mgr.git') { throw 'Should reject unrelated repo' }

# 2. Release ownership marker accepts both new and legacy, and writes legacy marker for pinned < 2.7.0 (#207 M10)
$dNew = Join-Path $root 'rel-new'
$dOld = Join-Path $root 'rel-old'
$dPinned = Join-Path $root 'rel-pinned-261'
New-Item -ItemType Directory -Path $dNew -Force | Out-Null
New-Item -ItemType Directory -Path $dOld -Force | Out-Null
New-Item -ItemType Directory -Path $dPinned -Force | Out-Null
Write-ReleaseOwnershipMarker -DirectoryPath $dNew -ReleaseTag 'v2.7.0'
$mNew = Read-ReleaseOwnershipMarker -DirectoryPath $dNew
if ($null -eq $mNew -or $mNew.ManagedBy -ne 'harness-mgr-installer') { throw 'Expected new harness-mgr-installer marker for v2.7.0' }
Write-ReleaseOwnershipMarker -DirectoryPath $dPinned -ReleaseTag 'v2.6.1'
$mPinned = Read-ReleaseOwnershipMarker -DirectoryPath $dPinned
if ($null -eq $mPinned -or $mPinned.ManagedBy -ne 'harness-manager-installer') { throw 'Expected legacy harness-manager-installer marker for pinned v2.6.1' }

[System.IO.File]::WriteAllText((Join-Path $dOld '.hm-installer-release.json'), '{"managedBy":"harness-manager-installer","mode":"release","version":"v2.6.1"}')
$mOld = Read-ReleaseOwnershipMarker -DirectoryPath $dOld
if ($null -eq $mOld -or $mOld.ManagedBy -ne 'harness-manager-installer') { throw 'Expected legacy harness-manager-installer marker to be accepted' }

# 3. Shim marker recognition accepts both new and legacy markers
$shimDir = Join-Path $root 'shims'
New-Item -ItemType Directory -Path $shimDir -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $shimDir 'hm.cmd'), "@echo off\`r\`n:: harness-manager-shim\`r\`n")
if (-not (Test-OwnedShimFile -FileName 'hm.cmd' -FilePath (Join-Path $shimDir 'hm.cmd'))) { throw 'Should accept legacy hm.cmd' }
[System.IO.File]::WriteAllText((Join-Path $shimDir 'hm.cmd'), "@echo off\`r\`n:: harness-mgr-shim\`r\`n")
if (-not (Test-OwnedShimFile -FileName 'hm.cmd' -FilePath (Join-Path $shimDir 'hm.cmd'))) { throw 'Should accept new hm.cmd' }
[System.IO.File]::WriteAllText((Join-Path $shimDir 'hm-shim.json'), '{"managedBy":"harness-manager-shim","node":"C:\\\\node.exe","entry":"C:\\\\app\\\\bin\\\\hm.js"}')
if (-not (Test-OwnedShimFile -FileName 'hm-shim.json' -FilePath (Join-Path $shimDir 'hm-shim.json'))) { throw 'Should accept legacy hm-shim.json' }
[System.IO.File]::WriteAllText((Join-Path $shimDir 'hm-shim.json'), '{"managedBy":"harness-mgr-shim","node":"C:\\\\node.exe","entry":"C:\\\\app\\\\bin\\\\hm.js"}')
if (-not (Test-OwnedShimFile -FileName 'hm-shim.json' -FilePath (Join-Path $shimDir 'hm-shim.json'))) { throw 'Should accept new hm-shim.json' }

# 3b. Version-compatible shim markers for pinned < 2.7.0 vs >= 2.7.0 (#207 Round 2 M9)
if ((Get-ShimMarkerOwnerForVersion -Version '2.6.1') -ne 'harness-manager-shim') { throw 'Expected legacy harness-manager-shim for 2.6.1' }
if ((Get-ShimMarkerOwnerForVersion -Version '2.7.0') -ne 'harness-mgr-shim') { throw 'Expected new harness-mgr-shim for 2.7.0' }
$fakeApp261 = Join-Path $root 'app-261'
New-Item -ItemType Directory -Path (Join-Path $fakeApp261 'bin') -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $fakeApp261 'package.json'), '{"name":"harness-mgr","version":"2.6.1"}')
[System.IO.File]::WriteAllText((Join-Path $fakeApp261 'bin\\hm.js'), '// entry')
$fakeNode = Join-Path $root 'node.exe'
[System.IO.File]::WriteAllText($fakeNode, 'stub')
$pinBin = Join-Path $root 'bin-261'
[void](Write-HmCmdShim -BinDir $pinBin -AppDir $fakeApp261 -NodePath $fakeNode -AppVersion '2.6.1')
$pinShimObj = Get-Content -LiteralPath (Join-Path $pinBin 'hm-shim.json') -Raw | ConvertFrom-Json
if ($pinShimObj.managedBy -ne 'harness-manager-shim') { throw "Expected legacy managedBy in hm-shim.json for 2.6.1, got: $($pinShimObj.managedBy)" }
$pinCmd = Get-Content -LiteralPath (Join-Path $pinBin 'hm.cmd') -Raw
if ($pinCmd -notmatch ':: harness-manager-shim') { throw "Expected legacy marker in hm.cmd for 2.6.1: $pinCmd" }

# 4. Safe cleanup of verified legacy app dir preserves non-empty parent and refuses unmanaged checkout
$fakeLocal = Join-Path $root 'fake-local'
$legacyApp = Join-Path $fakeLocal 'harness-manager\\app'
$newApp = Join-Path $fakeLocal 'harness-mgr\\app'
$binDir = Join-Path $root 'fake-bin'
New-Item -ItemType Directory -Path $legacyApp -Force | Out-Null
New-Item -ItemType Directory -Path $newApp -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $legacyApp 'package.json'), '{"name":"harness-mgr","version":"2.6.1"}')
[System.IO.File]::WriteAllText((Join-Path $legacyApp '.hm-installer-release.json'), '{"managedBy":"harness-manager-installer","mode":"release","version":"v2.6.1"}')
[System.IO.File]::WriteAllText((Join-Path $fakeLocal 'harness-manager\\keep.txt'), 'keep')

Remove-VerifiedLegacyAppInstall -LocalAppData $fakeLocal -NewInstallDir $newApp -BinDir $binDir
if (Test-Path -LiteralPath $legacyApp) { throw 'Verified legacy app dir should have been removed' }
if (-not (Test-Path -LiteralPath (Join-Path $fakeLocal 'harness-manager\\keep.txt'))) { throw 'Non-empty parent file must survive' }

# Unmanaged manual checkout must NEVER be deleted
$fakeLocal2 = Join-Path $root 'fake-local-2'
$manualApp = Join-Path $fakeLocal2 'harness-manager\\app'
New-Item -ItemType Directory -Path $manualApp -Force | Out-Null
[System.IO.File]::WriteAllText((Join-Path $manualApp 'package.json'), '{"name":"harness-mgr","version":"2.6.1"}')
Remove-VerifiedLegacyAppInstall -LocalAppData $fakeLocal2 -NewInstallDir (Join-Path $fakeLocal2 'harness-mgr\\app') -BinDir $binDir
if (-not (Test-Path -LiteralPath $manualApp)) { throw 'Manual checkout without ownership marker must NOT be removed' }

Write-Output 'PS1_HELPERS_OK'
`;
    fs.writeFileSync(testDriver, driverScript, 'utf8');

    const run = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', testDriver], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(run.status, 0, `PS1 helper check failed:\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    assert.ok(run.stdout.includes('PS1_HELPERS_OK'));
  });
});

test('#207: install.sh helpers accept new & legacy markers/URLs and safely clean up verified legacy app dir', (t) => {
  const bashExe = findBashExe();
  if (!bashExe) {
    t.skip('POSIX bash unavailable on Windows host');
    return;
  }

  withTempDir('hm-207-sh-helpers-', (root) => {
    const shSrc = fs.readFileSync(INSTALL_SH, 'utf8');
    const libSrc = shSrc.replace(/\nmain\s*$/, '\n');
    const libPath = path.join(root, 'install-lib.sh');
    fs.writeFileSync(libPath, libSrc, 'utf8');

    const snippet = `
set -euo pipefail
ROOT="$1"
LIB_PATH="$2"
export HOME="\${ROOT}/home"
export XDG_DATA_HOME="\${ROOT}/xdg-data"
mkdir -p "$HOME" "$XDG_DATA_HOME"
set --
source "$LIB_PATH"
NODE_OK=1

# 1. Repo URLs
for u in \
  "https://github.com/littledog-inds/harness-mgr" \
  "https://github.com/littledog-inds/harness-mgr.git" \
  "git@github.com:littledog-inds/harness-mgr.git" \
  "https://github.com/ookla-ariel-ride/harness-mgr" \
  "https://github.com/ookla-ariel-ride/harness-mgr.git" \
  "git@github.com:ookla-ariel-ride/harness-mgr.git" \
  "https://github.com/ookla-ariel-ride/harness-manager" \
  "https://github.com/ookla-ariel-ride/harness-manager.git" \
  "ssh://git@github.com/ookla-ariel-ride/harness-manager.git"; do
  is_canonical_origin_url "$u" || { echo "FAIL URL: $u" >&2; exit 1; }
done
if is_canonical_origin_url "https://github.com/other/harness-mgr.git"; then
  echo "FAIL unrelated URL accepted" >&2; exit 1
fi

# 2. Release markers (including pinned < 2.7.0 legacy marker compat #207 M10)
mkdir -p "\${ROOT}/rel-new" "\${ROOT}/rel-old" "\${ROOT}/rel-pinned"
write_release_ownership_marker "\${ROOT}/rel-new" "v2.7.0"
grep -q '"harness-mgr-installer"' "\${ROOT}/rel-new/.hm-installer-release.json"
has_release_ownership_marker "\${ROOT}/rel-new"
write_release_ownership_marker "\${ROOT}/rel-pinned" "v2.6.1"
grep -q '"harness-manager-installer"' "\${ROOT}/rel-pinned/.hm-installer-release.json"
has_release_ownership_marker "\${ROOT}/rel-pinned"
printf '{"managedBy":"harness-manager-installer","mode":"release","version":"v2.6.1"}\n' > "\${ROOT}/rel-old/.hm-installer-release.json"
has_release_ownership_marker "\${ROOT}/rel-old"

# 3. Wrapper markers (new harness-mgr-shim, legacy harness-manager-shim, legacy harness-manager-wrapper)
for m in "# harness-mgr-shim" "# harness-manager-shim" "# harness-manager-wrapper"; do
  cat > "\${ROOT}/hm-wrap" <<EOF
#!/usr/bin/env sh
\${m}
set -eu
exec node '\${ROOT}/app/bin/hm.js' "\\$@"
EOF
  is_recognized_wrapper "\${ROOT}/hm-wrap" || { echo "FAIL wrapper marker: $m" >&2; exit 1; }
done

# 4. Safe legacy cleanup (requires owned LEGACY_LOCK_DIR #207 R3 H1)
mkdir -p "\${XDG_DATA_HOME}/harness-manager/app" "\${XDG_DATA_HOME}/harness-mgr/app"
printf '{"name":"harness-mgr","version":"2.6.1"}\n' > "\${XDG_DATA_HOME}/harness-manager/app/package.json"
printf '{"managedBy":"harness-manager-installer","mode":"release","version":"v2.6.1"}\n' > "\${XDG_DATA_HOME}/harness-manager/app/.hm-installer-release.json"
printf 'keep\n' > "\${XDG_DATA_HOME}/harness-manager/keep.txt"
USING_DEFAULT_DIR=1
INSTALL_DIR="\${XDG_DATA_HOME}/harness-mgr/app"
LEGACY_INSTALL_DIR="\${XDG_DATA_HOME}/harness-manager/app"
# Without acquiring LEGACY_LOCK_DIR, cleanup must NOT delete LEGACY_INSTALL_DIR
LEGACY_LOCK_DIR=""
cleanup_verified_legacy_install
[ -d "\${XDG_DATA_HOME}/harness-manager/app" ] || { echo "FAIL deleted without lock ownership" >&2; exit 1; }
# After acquiring LEGACY_LOCK_DIR, cleanup removes verified legacy app while keeping sibling file
acquire_legacy_install_lock
cleanup_verified_legacy_install
[ ! -e "\${XDG_DATA_HOME}/harness-manager/app" ] || { echo "FAIL legacy app not removed" >&2; exit 1; }
[ -f "\${XDG_DATA_HOME}/harness-manager/keep.txt" ] || { echo "FAIL sibling file removed" >&2; exit 1; }

# Manual checkout without marker must NOT be deleted
mkdir -p "\${XDG_DATA_HOME}/harness-manager/app"
printf '{"name":"harness-mgr","version":"2.6.1"}\n' > "\${XDG_DATA_HOME}/harness-manager/app/package.json"
acquire_legacy_install_lock
cleanup_verified_legacy_install
[ -d "\${XDG_DATA_HOME}/harness-manager/app" ] || { echo "FAIL manual checkout deleted" >&2; exit 1; }

echo "SH_HELPERS_OK"
`;

    const scriptPath = path.join(root, 'check-install-helpers.sh');
    fs.writeFileSync(scriptPath, snippet, 'utf8');
    const run = spawnSync(bashExe, [scriptPath, root, libPath], { encoding: 'utf8', shell: false });
    assert.equal(run.status, 0, `install.sh helper check failed:\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    assert.ok(run.stdout.includes('SH_HELPERS_OK'));
  });
});

test('#207 Round 1 (H3, M8, M13, M14, M15): EXDEV staging/skipped-preservation, HM_BACKUP_DIR, .store.lock deferral, POSIX mode', () => {
  // 1. EXDEV mid-copy error cleans up temp sibling without polluting dstPath
  withTempDir('hm-207-exdev-fail-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'a.json'), '{"id":"a"}');
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'b.json'), '{"id":"b"}');

    let writeCalls = 0;
    const exdevFailFs = {
      ...fs,
      renameSync(oldP, newP) {
        if (path.basename(oldP) === 'themes') {
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        }
        return fs.renameSync(oldP, newP);
      },
      writeSync(...args) {
        writeCalls += 1;
        if (writeCalls >= 2) {
          const err = new Error('ENOSPC');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.writeSync(...args);
      },
    };

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs({ fs: exdevFailFs, force: true });
      assert.ok(res.errors.length > 0, 'expected ENOSPC error recorded');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes')), false, 'partial themes/ must not exist at dstPath');
      const leftoverTemps = fs.readdirSync(sb.targetConfigDir).filter((n) => n.startsWith('.hm-migrate-dir-'));
      assert.deepEqual(leftoverTemps, [], 'temp stage dir must be cleaned up on failure');
      assert.equal(fs.existsSync(path.join(sb.legacyConfigDir, 'themes', 'a.json')), true, 'source themes/ must stay intact');
    });
  });

  // 2. EXDEV with symlink child inside themes/: publishes copied regular files AND preserves source dir because hadSkipped=true
  withTempDir('hm-207-exdev-skip-', (root) => {
    const sb = createEnvSandbox(root);
    const outsideTarget = writeFileEnsure(path.join(root, 'outside.json'), '{"id":"outside"}');
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'good.json'), '{"id":"good"}');
    const symPath = path.join(sb.legacyConfigDir, 'themes', 'linked.json');
    const linked = trySymlinkSync(outsideTarget, symPath, 'file');

    const exdevFs = {
      ...fs,
      renameSync(oldP, newP) {
        if (path.basename(oldP) === 'themes') {
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        }
        return fs.renameSync(oldP, newP);
      },
    };

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs({ fs: exdevFs, force: true });
      assert.equal(res.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'good.json')), true);
      if (linked) {
        assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'linked.json')), false, 'symlink child must not be copied');
        assert.equal(fs.existsSync(symPath), true, 'source themes/ must be preserved when any entry was skipped');
      }
    });
  });

  // 3. HM_BACKUP_DIR pointing at legacy backups skips migrating backups/ (#207 M14)
  withTempDir('hm-207-backup-env-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
    withIsolatedEnv({ ...sb.env, HM_BACKUP_DIR: legacyBackups }, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(fs.existsSync(path.join(legacyBackups, 'snapshots', 's1.json')), true, 'legacy backups/ must not move when HM_BACKUP_DIR targets it');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false);
      assert.ok(res.skipped.some((s) => s.reason === 'hm-backup-dir-override'));
    });
  });

  // 4. Active .store.lock defers backups/ migration until cleared (#207 M15)
  withTempDir('hm-207-store-lock-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    const lockFile = writeFileEnsure(path.join(legacyBackups, '.store.lock'), '{"pid":999999}');
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');

    withIsolatedEnv(sb.env, () => {
      const res1 = platform.migrateLegacyAppDirs();
      assert.equal(fs.existsSync(path.join(legacyBackups, 'snapshots', 's1.json')), true, 'locked backups/ must be deferred');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false);
      assert.ok(res1.skipped.some((s) => s.reason === 'backup-store-locked'));

      // Remove lock and re-run without force — must migrate cleanly because pair was NOT permanently cached
      fs.unlinkSync(lockFile);
      const res2 = platform.migrateLegacyAppDirs();
      assert.equal(res2.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', 'snapshots', 's1.json')), true);
    });
  });

  // 5. POSIX read-only 0o400 config.json preserves 0o400 owner mode (#207 M13)
  if (!IS_WIN) {
    withTempDir('hm-207-ro-mode-', (root) => {
      const sb = createEnvSandbox(root);
      const srcCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
      fs.chmodSync(srcCfg, 0o400);
      withIsolatedEnv(sb.env, () => {
        const res = platform.migrateLegacyAppDirs();
        assert.equal(res.migrated, true);
        const dstStat = fs.statSync(path.join(sb.targetConfigDir, 'config.json'));
        assert.equal(dstStat.mode & 0o777, 0o400, 'migrated read-only config.json must retain 0o400 mode');
      });
    });
  }
});

test('#207 Round 1 (H7): migrated backup snapshots remap legacy config.json and themes/ on diff & restore', () => {
  withTempDir('hm-207-backup-remap-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }, null, 2) + '\n');
    const legacyTheme = writeFileEnsure(
      path.join(sb.legacyConfigDir, 'themes', 'sunset.json'),
      JSON.stringify({ id: 'sunset', name: 'Sunset', palette: {} }, null, 2) + '\n'
    );

    withIsolatedEnv(sb.env, () => {
      // Simulate pre-rename v2.6.1 snapshot (no exactPaths flag) recorded under legacy harness-manager paths
      const preSnap = createBackupSnapshot({
        trigger: 'manual',
        targets: [legacyCfg, legacyTheme],
        configDir: sb.legacyConfigDir,
        extraAllowedRoots: [sb.legacyConfigDir],
      });
      assert.equal(preSnap.ok, true, preSnap.error);
      const snapId = preSnap.snapshot.id;
      assert.equal(preSnap.snapshot.exactPaths, true, 'newly created snapshots must record exactPaths: true (#207 R3 H6)');
      // Strip exactPaths from the manifest file on disk to faithfully simulate a pre-rename v2.6.1 snapshot
      const legacySnapFile = path.join(sb.legacyConfigDir, 'backups', 'snapshots', `${snapId}.json`);
      const legacyManifest = JSON.parse(fs.readFileSync(legacySnapFile, 'utf8'));
      delete legacyManifest.exactPaths;
      fs.writeFileSync(legacySnapFile, JSON.stringify(legacyManifest, null, 2) + '\n', 'utf8');

      // Migrate legacy dirs to harness-mgr
      const mig = platform.migrateLegacyAppDirs();
      assert.equal(mig.migrated, true);

      // Verify remap helper maps config.json and themes/* but leaves non-config files untouched
      const targetCfg = path.join(sb.targetConfigDir, 'config.json');
      const targetTheme = path.join(sb.targetConfigDir, 'themes', 'sunset.json');
      assert.equal(remapLegacyConfigEntryPath(legacyCfg, { configDir: sb.targetConfigDir }), targetCfg);
      assert.equal(remapLegacyConfigEntryPath(legacyTheme, { configDir: sb.targetConfigDir }), targetTheme);
      const unrelated = path.join(sb.legacyConfigDir, 'app', 'bin', 'hm.js');
      assert.equal(remapLegacyConfigEntryPath(unrelated, { configDir: sb.targetConfigDir }), unrelated);

      // Mutate live harness-mgr/config.json after upgrade
      fs.writeFileSync(targetCfg, JSON.stringify({ theme: 'dracula' }, null, 2) + '\n', 'utf8');

      // Diff migrated snapshot against live harness-mgr/config.json (matching by NEW path!)
      const diffRes = diffBackupSnapshot(snapId, targetCfg, { configDir: sb.targetConfigDir });
      assert.equal(diffRes.ok, true, diffRes.error);
      assert.equal(diffRes.files.length, 1);
      assert.equal(diffRes.files[0].path, targetCfg);
      assert.equal(diffRes.files[0].status, 'modified');

      // Restore migrated snapshot -> writes to harness-mgr/config.json and captures live harness-mgr/config.json in pre-restore snapshot
      const restoreRes = restoreBackupSnapshot(snapId, { configDir: sb.targetConfigDir, targetPath: targetCfg });
      assert.equal(restoreRes.ok, true, restoreRes.error);
      assert.equal(JSON.parse(fs.readFileSync(targetCfg, 'utf8')).theme, 'nord');
      assert.ok(restoreRes.preRestoreSnapshotId, 'must create pre-restore safety snapshot of live harness-mgr/config.json');
      const preRestoreSnap = getBackupSnapshot(restoreRes.preRestoreSnapshotId, { configDir: sb.targetConfigDir });
      assert.equal(preRestoreSnap.ok, true);
      assert.ok(
        preRestoreSnap.snapshot.entries.some((e) => e.path === targetCfg),
        'pre-restore snapshot must capture live harness-mgr/config.json'
      );
    });
  });
});

test('#207 Round 1 (M11, M12, M16): --version/--help never migrate, --theme loads migrated custom theme, malformed canonical JSON does not fall back', () => {
  // 1. --version and --help must NOT migrate live user state (#207 M11)
  withTempDir('hm-207-meta-ro-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'sunset.json'), JSON.stringify({ id: 'sunset', name: 'Sunset', palette: { accent: '#ff8800' } }));

    const childEnv = {
      ...process.env,
      LOCALAPPDATA: sb.localAppData,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      XDG_DATA_HOME: sb.xdgData,
      NO_COLOR: '1',
    };
    delete childEnv.HM_CONFIG_DIR;
    delete childEnv.HM_BACKUP_DIR;

    for (const args of [['--version'], ['--help']]) {
      const r = spawnSync(process.execPath, [BIN_PATH, ...args], {
        env: childEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      assert.equal(r.status, 0, `hm ${args.join(' ')} failed: ${r.stderr}`);
      assert.equal(fs.existsSync(sb.targetConfigDir), false, `hm ${args.join(' ')} must NOT migrate or create harness-mgr/`);
    }

    // 2. First non-meta invocation with --theme sunset migrates themes/ and reloads custom themes BEFORE validating --theme (#207 M12)
    const runWithCustomTheme = spawnSync(process.execPath, [BIN_PATH, '--theme', 'sunset', 'config', '--json'], {
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(runWithCustomTheme.status, 0, `Expected --theme sunset to pass on first post-upgrade run:\n${runWithCustomTheme.stderr}`);
    assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'sunset.json')), true);
  });

  // 3. Malformed JSON in an accessible canonical config.json returns defaults (never falls back to legacy) (#207 M16)
  withTempDir('hm-207-malformed-canon-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), '{not-valid-json');
    withIsolatedEnv(sb.env, () => {
      const cfg = loadConfig();
      assert.equal(cfg.theme, 'copper-slate', 'malformed canonical config.json must return defaults, not fall back to legacy');
    });
  });
});

test('#207 Round 1 (M17, H1, H2, M9): registry cache re-keying and installer lock/safety checks', () => {
  // 1. Registry cache re-keying from legacy default URL -> new harness-mgr default URL (#207 M17)
  withTempDir('hm-207-reg-rekey-', (root) => {
    const cacheDir = path.join(root, 'cache');
    const legacyUrl = 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/catalog/registry.json';
    const bundled = loadBundledRegistry();
    const ok = writeCachedRemoteRegistry(bundled, legacyUrl, 1_700_000_000_000, cacheDir);
    assert.equal(ok, true);

    const hit = readCachedRemoteRegistry(DEFAULT_REGISTRY_URL, cacheDir);
    assert.ok(hit, 'expected cached default registry to fall back and re-key from legacy harness-manager URL');
    assert.equal(hit.url, DEFAULT_REGISTRY_URL);
    assert.equal(hit.fetchedAt, 1_700_000_000_000);
    assert.ok(Array.isArray(hit.data.apps) && hit.data.apps.length > 0);
    const rekeyedPath = getRegistryCacheFilePath(DEFAULT_REGISTRY_URL, cacheDir);
    assert.equal(fs.existsSync(rekeyedPath), true, 're-keyed cache file for harness-mgr default URL must be persisted');
  });

  // 2. Source structural checks for H1, H2, M9
  const ps1Src = fs.readFileSync(INSTALL_PS1, 'utf8');
  assert.ok(ps1Src.includes('Remove-DirectorySafe -Path $legacyAppDir'), 'install.ps1 must use reparse-safe Remove-DirectorySafe');
  assert.ok(ps1Src.includes('Resolve-PhysicalPathSafe'), 'install.ps1 must compare physical canonical paths');
  const removeCallIdx = ps1Src.indexOf('Remove-VerifiedLegacyAppInstall -LocalAppData $env:LOCALAPPDATA');
  const finallyIdx = ps1Src.indexOf('Release-InstallLock -LockHandle $shimLock');
  assert.ok(removeCallIdx > 0 && finallyIdx > removeCallIdx, 'Remove-VerifiedLegacyAppInstall must run while shim lock is held (#207 M9)');

  const shSrc = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.ok(shSrc.includes('"$dir" -ef "$INSTALL_DIR"'), 'install.sh must check physical inode identity (-ef) before deleting legacy dir');
  assert.ok(shSrc.includes('paths_overlap "$dir_real" "$inst_real"'), 'install.sh must check canonical physical overlap before deleting legacy dir');
});

test('#207 Round 1 (M18): updater opens the legacy Fish profile with O_NONBLOCK', { skip: IS_WIN }, async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-207-fish-'));
  t.after(() => rmTemp(homeDir));
  const conf = path.join(homeDir, '.config', 'fish', 'conf.d');
  const legacy = writeFileEnsure(path.join(conf, 'harness-manager.fish'), 'fish_add_path /opt/hm-test\n');
  const savedPath = process.env.PATH;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });
  const open = t.mock.method(fs, 'openSync');
  const result = await addDirToUserPath('/opt/hm-test', () => {}, { homeDir, env: { SHELL: '/bin/fish' } });
  assert.equal(result.ok, true);
  const calls = open.mock.calls.filter(call => call.arguments[0] === legacy);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].arguments[1] & fs.constants.O_NONBLOCK);
  assert.equal(fs.existsSync(path.join(conf, 'harness-mgr.fish')), false);
});

test('#207 Round 2 (H1, H2, H3): mixed-generation snapshot preserves distinct targets, exclusive .store.lock reclaim, and ELOCKED guard prevents competing store', () => {
  // 1. Mixed-generation snapshot containing BOTH legacy & canonical config.json keeps both distinct (#207 R2 H1)
  withTempDir('hm-207-r2-mixed-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }) + '\n');
    const canonicalCfg = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }) + '\n');

    withIsolatedEnv(sb.env, () => {
      const snap = createBackupSnapshot({
        trigger: 'config-purge',
        targets: [canonicalCfg, legacyCfg],
        configDir: sb.targetConfigDir,
        extraAllowedRoots: [sb.targetConfigDir, sb.legacyConfigDir],
      });
      assert.equal(snap.ok, true, snap.error);
      assert.equal(snap.snapshot.entries.length, 2);

      // Mutate both files, then restore entire mixed-generation snapshot -> each file restores to its OWN distinct path
      fs.writeFileSync(canonicalCfg, JSON.stringify({ theme: 'copper-slate' }) + '\n', 'utf8');
      fs.writeFileSync(legacyCfg, JSON.stringify({ theme: 'copper-slate' }) + '\n', 'utf8');

      const diffRes = diffBackupSnapshot(snap.snapshot.id, undefined, {
        configDir: sb.targetConfigDir,
        extraAllowedRoots: [sb.targetConfigDir, sb.legacyConfigDir],
      });
      assert.equal(diffRes.ok, true, diffRes.error);
      const diffPaths = diffRes.files.map((f) => f.path);
      assert.ok(diffPaths.includes(canonicalCfg), 'mixed diff must preserve canonical path');
      assert.ok(diffPaths.includes(legacyCfg), 'mixed diff must preserve legacy path distinctly');

      const restoreRes = restoreBackupSnapshot(snap.snapshot.id, {
        configDir: sb.targetConfigDir,
        extraAllowedRoots: [sb.targetConfigDir, sb.legacyConfigDir],
      });
      assert.equal(restoreRes.ok, true, restoreRes.error);
      assert.equal(JSON.parse(fs.readFileSync(canonicalCfg, 'utf8')).theme, 'dracula');
      assert.equal(JSON.parse(fs.readFileSync(legacyCfg, 'utf8')).theme, 'nord');
    });
  });

  // 2. Live lock on legacy backups/ defers migration AND blocks creating a competing empty canonical store (#207 R2 H2, H3)
  withTempDir('hm-207-r2-locked-store-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    const liveLock = writeFileEnsure(
      path.join(legacyBackups, '.store.lock'),
      JSON.stringify({ pid: process.pid, token: 'live-owner', createdAt: Date.now() }) + '\n'
    );
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
    const targetFile = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));

    withIsolatedEnv(sb.env, () => {
      // Calling createBackupSnapshot on default store while legacy store is live-locked MUST fail with ELOCKED
      // and MUST NOT create a competing harness-mgr/backups directory!
      const blocked = createBackupSnapshot({ trigger: 'manual', targets: [targetFile] });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'ELOCKED');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false, 'must not create competing empty canonical backups/ while legacy store is locked');

      // Replace with stale dead-PID lock (> 60s old) -> exclusive lock reclaim succeeds, moves backups/, and cleans up its lock at destination!
      fs.writeFileSync(
        liveLock,
        JSON.stringify({ pid: 99999999, token: 'dead-owner', createdAt: Date.now() - 120_000 }) + '\n',
        'utf8'
      );
      const past = new Date(Date.now() - 120_000);
      fs.utimesSync(liveLock, past, past);

      const mig = platform.migrateLegacyAppDirs();
      assert.equal(mig.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', 'snapshots', 's1.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', '.store.lock')), false, 'migration lock must be released at destination after rename');
    });
  });
});

test('#207 Round 2 (H4, H5, M10, M11): EXDEV retains source, no-link-support defers without clobbering, HM_CONFIG_DIR still migrates separate cache, oversized files skipped', () => {
  // 1. EXDEV copy retains srcPath untouched even when all files copied cleanly (#207 R2 H4)
  withTempDir('hm-207-r2-exdev-keep-', (root) => {
    const sb = createEnvSandbox(root);
    const srcTheme = writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 'clean.json'), '{"id":"clean"}');
    const exdevFs = {
      ...fs,
      renameSync(oldP, newP) {
        if (path.basename(oldP) === 'themes') {
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        }
        return fs.renameSync(oldP, newP);
      },
    };
    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs({ fs: exdevFs, force: true });
      assert.equal(res.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 'clean.json')), true);
      assert.equal(fs.existsSync(srcTheme), true, 'EXDEV copy must retain source directory untouched');
    });
  });

  // 2. When linkSync fails with ENOTSUP/EPERM, defer without falling back to clobbering renameSync (#207 R2 H5)
  withTempDir('hm-207-r2-nolink-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    let renameCalled = false;
    const noLinkFs = {
      ...fs,
      linkSync() {
        const err = new Error('ENOTSUP');
        err.code = 'ENOTSUP';
        throw err;
      },
      renameSync(...args) {
        renameCalled = true;
        return fs.renameSync(...args);
      },
    };
    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs({ fs: noLinkFs, force: true });
      assert.equal(renameCalled, false, 'must NEVER fall back to clobbering renameSync when linkSync is unsupported');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'config.json')), false);
      assert.ok(res.skipped.some((s) => s.reason === 'no-link-support'));
      assert.equal(
        fs.readdirSync(sb.targetConfigDir).some((n) => n.startsWith('.hm-migrate-')),
        false,
        'temp sibling must be cleaned up when linkSync is unsupported'
      );
    });
  });

  // 3. Oversized version-cache.json (> 256 KiB) is bounded and skipped cleanly (#207 R2 M11)
  withTempDir('hm-207-r2-oversized-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(path.join(sb.legacyCacheDir, 'version-cache.json'), 'x'.repeat(300 * 1024));
    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'version-cache.json')), false, 'oversized version-cache.json must be skipped');
      assert.ok(res.skipped.some((s) => s.reason === 'oversized'));
      // Pair is cached (not retried endlessly)
      const res2 = platform.migrateLegacyAppDirs();
      assert.equal(res2.alreadyChecked, true);
    });
  });

  // 4. On POSIX, loadConfig() with HM_CONFIG_DIR env var still migrates separate default XDG cache dir (#207 R2 M10)
  if (!IS_WIN) {
    withTempDir('hm-207-r2-hm-cfg-cache-', (root) => {
      const sb = createEnvSandbox(root);
      const customCfgDir = path.join(root, 'custom-hm-cfg');
      writeFileEnsure(path.join(customCfgDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
      writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }));
      writeFileEnsure(path.join(sb.legacyCacheDir, 'version-cache.json'), '{"ok":true}');
      withIsolatedEnv({ ...sb.env, HM_CONFIG_DIR: customCfgDir }, () => {
        const cfg = loadConfig();
        assert.equal(cfg.theme, 'nord');
        assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'config.json')), false, 'config dir skipped under HM_CONFIG_DIR');
        assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'version-cache.json')), true, 'separate default cache dir still migrates');
      });
    });
  }
});

test('#207 Round 2 (H6, H7, M8): install.sh legacy lock, bidirectional bind-mount check, and version-compatible wrapper marker', () => {
  const shSrc = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.ok(shSrc.includes('acquire_legacy_install_lock'), 'install.sh must acquire legacy install lock before wrapper publication');
  assert.ok(shSrc.includes('LEGACY_LOCK_DIR='), 'install.sh must track LEGACY_LOCK_DIR for cleanup trap');
  assert.ok(
    shSrc.includes('is_same_or_ancestor_existing "$dir" "$INSTALL_DIR"') &&
      shSrc.includes('is_same_or_ancestor_existing "$INSTALL_DIR" "$dir"'),
    'install.sh must check bind-mount ancestors in both directions'
  );
  assert.ok(shSrc.includes('wrapper_marker_for_version'), 'install.sh must select version-compatible wrapper marker');
});

test('#207 Round 3 (H3, H4, M7, M9, M10): saveConfigSafe preserves legacy settings, EXDEV backup completeness + 4 MiB cap, .lock.reclaim recovery, Windows HM_CONFIG_DIR cache migration, physical HM_BACKUP_DIR guard', () => {
  // 1. saveConfigSafe merges over legacy harness-manager/config.json when canonical config.json does not yet exist (#207 R3 H3)
  withTempDir('hm-207-r3-save-merge-', (root) => {
    const sb = createEnvSandbox(root);
    writeFileEnsure(
      path.join(sb.legacyConfigDir, 'config.json'),
      JSON.stringify({
        theme: 'nord',
        pinnedVersions: { claude: '1.2.3' },
        ignoredHarnesses: ['copilot'],
        updateOverrides: { codex: 'npm i -g @openai/codex@latest' },
      })
    );
    withIsolatedEnv(sb.env, () => {
      // Simulate deferred migration (no target config.json yet) -> saveConfigSafe({ density: 'compact' }) must preserve pins/overrides
      const res = saveConfigSafe({ density: 'compact' });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.config.density, 'compact');
      assert.equal(res.config.theme, 'nord');
      assert.deepEqual(res.config.pinnedVersions, { claude: '1.2.3' });
      assert.deepEqual(res.config.ignoredHarnesses, ['copilot']);
      assert.deepEqual(res.config.updateOverrides, { codex: 'npm i -g @openai/codex@latest' });
    });
  });

  // 2. EXDEV backups/ copy supports 3 MiB manifest (<= 4 MiB cap) and refuses partial publish when hadSkipped=true (#207 R3 H4)
  withTempDir('hm-207-r3-exdev-backup-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 'big.json'), 'a'.repeat(3 * 1024 * 1024));
    const outsideFile = writeFileEnsure(path.join(root, 'outside.json'), '{}');
    const symInside = path.join(legacyBackups, 'snapshots', 'sym.json');
    const linked = trySymlinkSync(outsideFile, symInside, 'file');

    const exdevFs = {
      ...fs,
      renameSync(oldP, newP) {
        if (path.basename(oldP) === 'backups') {
          const err = new Error('EXDEV');
          err.code = 'EXDEV';
          throw err;
        }
        return fs.renameSync(oldP, newP);
      },
    };

    withIsolatedEnv(sb.env, () => {
      if (linked) {
        // With symlink inside backups/, EXDEV must NOT publish partial backups/ and must clean up stageDir
        const resIncomplete = platform.migrateLegacyAppDirs({ fs: exdevFs, force: true });
        assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false, 'incomplete EXDEV backups/ must not be published');
        assert.ok(resIncomplete.skipped.some((s) => s.reason === 'backup-copy-incomplete'));
        fs.unlinkSync(symInside);
      }

      // Without symlink, 3 MiB manifest copies completely under 4 MiB cap and publishes cleanly
      const resComplete = platform.migrateLegacyAppDirs({ fs: exdevFs, force: true });
      assert.equal(resComplete.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', 'snapshots', 'big.json')), true);
    });
  });

  // 3. Abandoned dead-PID .lock.reclaim is recovered alongside stale .store.lock (#207 R3 M7)
  withTempDir('hm-207-r3-reclaim-recover-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    const staleLock = writeFileEnsure(
      path.join(legacyBackups, '.store.lock'),
      JSON.stringify({ pid: 99999999, token: 'dead-1', createdAt: Date.now() - 120_000 }) + '\n'
    );
    const staleReclaim = writeFileEnsure(
      path.join(legacyBackups, '.lock.reclaim'),
      JSON.stringify({ pid: 99999998, token: 'dead-2', createdAt: Date.now() - 120_000 }) + '\n'
    );
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
    const past = new Date(Date.now() - 120_000);
    fs.utimesSync(staleLock, past, past);
    fs.utimesSync(staleReclaim, past, past);

    withIsolatedEnv(sb.env, () => {
      const res = platform.migrateLegacyAppDirs();
      assert.equal(res.migrated, true, 'abandoned .lock.reclaim must be recovered so backup migration succeeds');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', 'snapshots', 's1.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', '.store.lock')), false);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups', '.lock.reclaim')), false);
    });
  });

  // 4. Even on Windows (shared dir) with HM_CONFIG_DIR set, cache-only files still migrate while config/themes/backups stay untouched,
  //    and unsetting HM_CONFIG_DIR afterward still migrates config/themes/backups cleanly (#207 R3 M9)
  withTempDir('hm-207-r3-win-cache-hmcfg-', (root) => {
    const sb = createEnvSandbox(root);
    const customCfgDir = path.join(root, 'custom-cfg');
    writeFileEnsure(path.join(customCfgDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'dracula' }));
    writeFileEnsure(path.join(sb.legacyConfigDir, 'themes', 't.json'), '{"id":"t"}');
    writeFileEnsure(path.join(sb.legacyCacheDir, 'version-cache.json'), '{"ok":true}');

    withIsolatedEnv({ ...sb.env, HM_CONFIG_DIR: customCfgDir }, () => {
      const res1 = platform.migrateLegacyAppDirs();
      assert.equal(res1.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetCacheDir, 'version-cache.json')), true, 'cache file must migrate even with HM_CONFIG_DIR set');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'config.json')), false, 'config.json must stay untouched when HM_CONFIG_DIR is set');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes')), false, 'themes/ must stay untouched when HM_CONFIG_DIR is set');
    });

    // Unset HM_CONFIG_DIR -> scope key differs, so config/themes now migrate cleanly
    withIsolatedEnv(sb.env, () => {
      const res2 = platform.migrateLegacyAppDirs();
      assert.equal(res2.migrated, true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'config.json')), true);
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'themes', 't.json')), true);
    });
  });

  // 5. Symlinked HM_BACKUP_DIR pointing at legacy backups/ is detected via physical path (#207 R3 M10)
  withTempDir('hm-207-r3-sym-backup-env-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
    const backupAlias = path.join(root, 'backup-alias');
    const linked = trySymlinkSync(legacyBackups, backupAlias, 'dir');
    if (linked) {
      withIsolatedEnv({ ...sb.env, HM_BACKUP_DIR: backupAlias }, () => {
        const res = platform.migrateLegacyAppDirs();
        assert.equal(fs.existsSync(path.join(legacyBackups, 'snapshots', 's1.json')), true, 'symlinked HM_BACKUP_DIR must prevent moving legacy backups/');
        assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false);
        assert.ok(res.skipped.some((s) => s.reason === 'hm-backup-dir-override'));
      });
    }
  });
});

test('#207 Round 3 (H5, H6, M8, L12, H1, H2): exactPaths post-rename snapshots, ..dark.json theme remap, canonical configDir ELOCKED guard + purge abort, symlinked legacy root not ELOCKED, install.sh mount/lock checks', () => {
  // 1. Post-rename snapshot with exactPaths: true restores to exact legacy path (never hijacking canonical config.json) (#207 R3 H6)
  //    AND theme filename starting with `..` (..dark.json) remaps cleanly (#207 R3 L12)
  withTempDir('hm-207-r3-exact-paths-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyCfg = writeFileEnsure(path.join(sb.legacyConfigDir, 'config.json'), JSON.stringify({ theme: 'legacy-val' }) + '\n');
    const canonicalCfg = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'canonical-val' }) + '\n');
    const dotDotTheme = path.join(sb.legacyConfigDir, 'themes', '..dark.json');
    const expectedDotDotTarget = path.join(sb.targetConfigDir, 'themes', '..dark.json');

    withIsolatedEnv(sb.env, () => {
      assert.equal(remapLegacyConfigEntryPath(dotDotTheme, { configDir: sb.targetConfigDir }), expectedDotDotTarget);

      const postSnap = createBackupSnapshot({
        trigger: 'manual',
        targets: [legacyCfg],
        configDir: sb.targetConfigDir,
        extraAllowedRoots: [sb.targetConfigDir, sb.legacyConfigDir],
      });
      assert.equal(postSnap.ok, true, postSnap.error);
      assert.equal(postSnap.snapshot.exactPaths, true);

      // Mutate legacyCfg and restore postSnap -> must restore legacyCfg and leave canonicalCfg completely untouched
      fs.writeFileSync(legacyCfg, JSON.stringify({ theme: 'changed' }) + '\n', 'utf8');
      const rRes = restoreBackupSnapshot(postSnap.snapshot.id, {
        configDir: sb.targetConfigDir,
        extraAllowedRoots: [sb.targetConfigDir, sb.legacyConfigDir],
      });
      assert.equal(rRes.ok, true, rRes.error);
      assert.equal(JSON.parse(fs.readFileSync(legacyCfg, 'utf8')).theme, 'legacy-val');
      assert.equal(JSON.parse(fs.readFileSync(canonicalCfg, 'utf8')).theme, 'canonical-val', 'exactPaths snapshot must never overwrite canonical config.json');
    });
  });

  // 2. Passing configDir: canonicalCfgDir STILL enforces ELOCKED when legacy backups/ is live-locked,
  //    AND `hm config purge --yes --json` aborts cleanly without deleting configs! (#207 R3 H5)
  withTempDir('hm-207-r3-purge-elocked-', (root) => {
    const sb = createEnvSandbox(root);
    const legacyBackups = path.join(sb.legacyConfigDir, 'backups');
    writeFileEnsure(
      path.join(legacyBackups, '.store.lock'),
      JSON.stringify({ pid: process.pid, token: 'live-holder', createdAt: Date.now() }) + '\n'
    );
    writeFileEnsure(path.join(legacyBackups, 'snapshots', 's1.json'), '{"ok":true}');
    const canonCfg = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));

    withIsolatedEnv(sb.env, () => {
      const blocked = createBackupSnapshot({
        trigger: 'config-purge',
        targets: [canonCfg],
        configDir: sb.targetConfigDir,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'ELOCKED');
      assert.equal(fs.existsSync(path.join(sb.targetConfigDir, 'backups')), false);
    });

    const childEnv = {
      ...process.env,
      LOCALAPPDATA: sb.localAppData,
      XDG_CONFIG_HOME: sb.xdgConfig,
      XDG_CACHE_HOME: sb.xdgCache,
      XDG_DATA_HOME: sb.xdgData,
      NO_COLOR: '1',
    };
    delete childEnv.HM_CONFIG_DIR;
    delete childEnv.HM_BACKUP_DIR;
    const purgeRun = spawnSync(process.execPath, [BIN_PATH, 'config', 'purge', '--yes', '--json'], {
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(purgeRun.status, 1, 'hm config purge must abort cleanly when backup store is ELOCKED');
    const purgePayload = JSON.parse(purgeRun.stdout);
    assert.equal(purgePayload.ok, false);
    assert.equal(purgePayload.code, 'ELOCKED');
    assert.equal(fs.existsSync(canonCfg), true, 'config.json must NOT be deleted when pre-purge backup fails with ELOCKED');
  });

  // 3. Symlinked legacy root must NOT cause false ELOCKED (#207 R3 M8)
  withTempDir('hm-207-r3-sym-not-elocked-', (root) => {
    const sb = createEnvSandbox(root);
    const realElsewhere = path.join(root, 'elsewhere');
    writeFileEnsure(path.join(realElsewhere, 'backups', 'snapshots', 's1.json'), '{}');
    const linked = trySymlinkSync(realElsewhere, sb.legacyConfigDir, 'dir');
    if (linked) {
      const canonCfg = writeFileEnsure(path.join(sb.targetConfigDir, 'config.json'), JSON.stringify({ theme: 'nord' }));
      withIsolatedEnv(sb.env, () => {
        const snap = createBackupSnapshot({ trigger: 'manual', targets: [canonCfg] });
        assert.equal(snap.ok, true, snap.error || 'symlinked legacy root must not trigger false ELOCKED');
      });
    }
  });

  // 4. install.sh structural verification for H1 & H2
  const shSrc = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.ok(shSrc.includes('if [ -z "${LEGACY_LOCK_DIR:-}" ] || [ ! -d "$LEGACY_LOCK_DIR" ]; then'), 'install.sh must require owned LEGACY_LOCK_DIR before cleanup');
  assert.ok(shSrc.includes('legacy_tree_has_mount_point'), 'install.sh must check for nested mount points before recursive legacy cleanup');
});
