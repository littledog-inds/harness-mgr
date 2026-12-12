// A separate process lets the parent interrupt real writers without changing their production code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function checkpoint(staged, destination, method) {
  process.send({ staged, destination, method });
  // Keep synchronous writers at this exact boundary until the parent kills the process.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 45_000);
  throw new Error('Parent missed crash checkpoint');
}

async function run(operation, boundary, snapshotId) {
  const cwd = process.cwd();
  const configDir = process.env.HM_CONFIG_DIR;
  const opts = { cwd, configDir, homeDir: process.env.HOME, extraAllowedRoots: [cwd] };
  function beforePublish(from, to, method) {
    if (to === boundary || (boundary === 'manifest' &&
        path.dirname(to) === path.join(configDir, 'backups', 'snapshots') && to.endsWith('.json'))) {
      checkpoint(from, to, method);
    }
  }
  if (boundary && boundary !== 'after-fetch') {
    const rename = fs.promises.rename.bind(fs.promises);
    const renameSync = fs.renameSync;
    const link = fs.promises.link.bind(fs.promises);
    fs.promises.rename = async (from, to) => {
      beforePublish(from, to, 'rename');
      return rename(from, to);
    };
    fs.renameSync = (from, to) => {
      beforePublish(from, to, 'rename');
      return renameSync(from, to);
    };
    fs.promises.link = async (from, to) => {
      beforePublish(from, to, 'link');
      return link(from, to);
    };
  }

  switch (operation) {
    case 'backup': {
      const { createBackupSnapshotAsync } = await import('../../src/backup.js');
      return createBackupSnapshotAsync({ ...opts, targets: ['a.json', 'b.json'].map(name => path.join(cwd, name)) });
    }
    case 'restore': {
      const { restoreBackupSnapshotAsync } = await import('../../src/backup.js');
      return restoreBackupSnapshotAsync(snapshotId, opts);
    }
    case 'sync': {
      const { syncRules } = await import('../../src/sync/rules-sync.js');
      return syncRules({ ...opts, projectRoot: cwd, targets: ['gemini'] });
    }
    case 'doctor': {
      const bin = new URL('../../bin/hm.js', import.meta.url);
      process.argv = [process.execPath, fileURLToPath(bin), 'doctor', '--fix', 'instruction-hygiene', '--yes', '--json', '--offline'];
      await import(bin.href);
      return;
    }
    case 'config': {
      const { saveConfig } = await import('../../src/config.js');
      return saveConfig({ theme: 'dracula' }, { configDir });
    }
    case 'other-host': {
      // Model a stage left by another host that shares this same config directory.
      const host = os.hostname();
      os.hostname = () => host + '-other';
      const { stagePrefix } = await import('../../src/atomic-stage.js');
      return { ok: true, prefix: stagePrefix(path.join(configDir, 'config.json'), '.config') };
    }
    case 'self-update': {
      const { runSelfUpdate } = await import('../../src/self-update.js');
      return runSelfUpdate(() => {}, {
        installDir: path.join(cwd, 'install'),
        expectedVersion: '1.1.0',
        beforeChange: () => {
          if (boundary === 'after-fetch') checkpoint(null, 'after-fetch');
        },
      });
    }
    default:
      throw new Error('Unknown crash fixture operation');
  }
}

// Default node --test discovery may load every JavaScript file below test/.
if (process.argv[2] === '--durability-child' && process.send) {
  const result = await run(...process.argv.slice(3));
  if (result !== undefined) process.send({ result });
}
