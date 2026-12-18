// Regression tests for #837: missing-dir ancestor pinning in saveConfig(), Windows PATH staged
// record content verification, positive-path symlinked config backup+save, and `hm backup verify`
// repair hints for non-quarantinable / mixed manifests.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BACKUP_SCHEMA_VERSION,
  MAX_MANIFEST_BYTES,
  createBackupSnapshot,
  getBackupSnapshot,
  pruneBackupStore,
} from '../../src/backup.js';
import { saveConfig } from '../../src/api.js';
import { backupConfigBeforeSave } from '../../src/config-backup.js';
import { replaceConfigSafe, saveConfigSafe } from '../../src/config.js';
import { applyDoctorFix } from '../../src/doctor-fixers.js';
import { matchesPinnedAncestor, realpathPhysical, stageInPhysicalDir, verifyStagedFile } from '../../src/physical-dir.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-837-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const store = path.join(configDir, 'backups');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: store,
    NO_COLOR: '1',
    PAGER: '',
  };
  return { root, homeDir, configDir, store, env, opts: { homeDir, configDir } };
}

function runHm(args, s) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: s.root,
    env: s.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

function trySymlink(target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (IS_WIN && (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'ENOTSUP')) return false;
    throw err;
  }
}

function storeWithTwoSnapshots(t) {
  const s = sandbox(t);
  const f1 = path.join(s.homeDir, '.claude', 'settings.json');
  const f2 = path.join(s.homeDir, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(f1), { recursive: true });
  fs.mkdirSync(path.dirname(f2), { recursive: true });
  fs.writeFileSync(f1, '{"a":1}\n');
  fs.writeFileSync(f2, 'model = "test"\n');
  const one = createBackupSnapshot({ ...s.opts, targets: [f1], trigger: 'auto:test-one' });
  const two = createBackupSnapshot({ ...s.opts, targets: [f2], trigger: 'auto:test-two' });
  assert.equal(one.ok, true, one.error);
  assert.equal(two.ok, true, two.error);
  return { s, one: one.snapshot, two: two.snapshot };
}

function pathAdapter(values) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => values[Math.min(calls.reads++, values.length - 1)],
    writeUserPath: async (value, kind) => {
      calls.writes.push({ value, kind });
      return { ok: true };
    },
  };
}

const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

// ── 1. First saveConfig() into a missing config directory pins nearest existing physical ancestor ─

test('first saveConfig() into a non-existent nested config directory succeeds and pins nearest physical ancestor', async (t) => {
  const s = sandbox(t);
  const missingNested = path.join(s.root, 'brand-new', 'nested', 'cfg');
  const backup = await backupConfigBeforeSave({ configDir: missingNested }, null);
  assert.equal(backup.ok, true, backup.error);
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, null);
  assert.equal(backup.expectedTarget, path.join(missingNested, 'config.json'));
  assert.equal(backup.expectedAncestor?.path, s.root, 'pins nearest existing physical ancestor');
  assert.equal(typeof backup.expectedAncestor?.dev, 'bigint');
  assert.equal(typeof backup.expectedAncestor?.ino, 'bigint');

  const saved = await saveConfig({ theme: 'dracula' }, { configDir: missingNested });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.equal(saved.data.backupId, null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(missingNested, 'config.json'), 'utf8')).theme, 'dracula');
  if (!IS_WIN) {
    assert.equal(fs.statSync(path.join(missingNested, 'config.json')).mode & 0o077, 0, 'config written 0600');
  }
});

test('first save into a missing config directory rejects a concurrent dangling directory symlink swap with ECONFLICT', async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'dangling-target-dir');
  const nonexistentElsewhere = path.join(s.root, 'does-not-exist-elsewhere');
  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.expectedAncestor?.path, s.root);

  if (!trySymlink(nonexistentElsewhere, missingDir, IS_WIN ? 'junction' : 'dir')) {
    return t.skip('symlink/junction privilege unavailable');
  }

  const res = saveConfigSafe(
    { theme: 'dracula' },
    {
      configDir: missingDir,
      expectedHash: backup.expectedHash,
      expectedTarget: backup.expectedTarget,
      expectedAncestor: backup.expectedAncestor,
    },
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT', 'dangling symlink swap must fail with ECONFLICT before mkdirSync');
  assert.equal(fs.existsSync(nonexistentElsewhere), false, 'target directory was never created');
});

test('first save into a missing config directory rejects a concurrent replacement of the nearest existing physical ancestor', async (t) => {
  const s = sandbox(t);
  const ancestor = path.join(s.root, 'ancestor');
  const movedAway = path.join(s.root, 'ancestor-old');
  const elsewhere = path.join(s.root, 'elsewhere');
  fs.mkdirSync(ancestor);
  fs.mkdirSync(elsewhere);
  const missingDir = path.join(ancestor, 'cfg');

  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.expectedAncestor?.path, ancestor);

  // Swap the existing ancestor directory itself with a symlink to elsewhere
  fs.renameSync(ancestor, movedAway);
  if (!trySymlink(elsewhere, ancestor, IS_WIN ? 'junction' : 'dir')) {
    return t.skip('symlink/junction privilege unavailable');
  }

  const symlinkSwap = replaceConfigSafe(
    { theme: 'dracula' },
    {
      configDir: missingDir,
      expectedHash: backup.expectedHash,
      expectedTarget: backup.expectedTarget,
      expectedAncestor: backup.expectedAncestor,
    },
  );
  assert.equal(symlinkSwap.ok, false);
  assert.equal(symlinkSwap.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(elsewhere, 'cfg')), false, 'nothing created through swapped ancestor link');

  // Even replacing the ancestor with a brand-new real directory (new inode) is rejected when ino !== 0n
  fs.unlinkSync(ancestor);
  fs.mkdirSync(ancestor);
  if (backup.expectedAncestor && backup.expectedAncestor.ino !== 0n) {
    const inodeSwap = replaceConfigSafe(
      { theme: 'dracula' },
      {
        configDir: missingDir,
        expectedHash: backup.expectedHash,
        expectedTarget: backup.expectedTarget,
        expectedAncestor: backup.expectedAncestor,
      },
    );
    assert.equal(inodeSwap.ok, false);
    assert.equal(inodeSwap.code, 'ECONFLICT');
    assert.equal(fs.existsSync(path.join(ancestor, 'cfg')), false, 'nothing created under replaced ancestor inode');
  }
});

test('end-to-end saveConfig() into a missing config directory rejects a mid-save directory symlink swap', async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'race-missing-dir');
  const displaced = path.join(s.root, 'race-displaced-dir');
  const elsewhere = path.join(s.root, 'race-elsewhere');
  fs.mkdirSync(elsewhere);

  let swapped = false;
  let skippedNoSymlink = false;
  const racingConfig = {
    get theme() {
      if (!swapped && fs.existsSync(missingDir)) {
        swapped = true;
        fs.renameSync(missingDir, displaced);
        if (!trySymlink(elsewhere, missingDir, IS_WIN ? 'junction' : 'dir')) {
          fs.renameSync(displaced, missingDir);
          skippedNoSymlink = true;
        }
      }
      return 'dracula';
    },
  };

  const res = await saveConfig(racingConfig, { configDir: missingDir, replace: true });
  if (skippedNoSymlink) return t.skip('symlink/junction privilege unavailable');
  assert.equal(swapped, true, 'getter must execute the mid-save directory swap');
  assert.equal(res.ok, false, 'mid-save swap of newly created config dir must be rejected');
  assert.match(res.error?.message || '', /Config changed/i);
  assert.equal(fs.existsSync(path.join(elsewhere, 'config.json')), false, 'symlink destination was never written');
});

test('matchesPinnedAncestor verifies directory type, canonical path, and dev/ino identity', (t) => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'pin-me');
  fs.mkdirSync(dir);
  const st = fs.lstatSync(dir, { bigint: true });
  assert.equal(matchesPinnedAncestor(null), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino }), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: 0n }), true);
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev + 1n, ino: 0n }), false, 'dev mismatch fails even when pinned ino is 0n');
  if (st.ino !== 0n) {
    assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino + 1n }), false);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(matchesPinnedAncestor({ path: dir, dev: st.dev, ino: st.ino }), false);
  const notADir = path.join(s.root, 'not-a-dir');
  fs.writeFileSync(notADir, 'not-a-dir\n');
  assert.equal(matchesPinnedAncestor({ path: notADir, dev: st.dev, ino: 0n }), false);
});

// ── 2. Windows PATH fixer verifies staged record content/fd/hash before registry write ─────────

test('verifyStagedFile accepts an intact staged record and rejects content tampering, deletion, or replacement', (t) => {
  const s = sandbox(t);
  const payload = JSON.stringify({ previousValue: 'C:\\a;C:\\a', nextValue: 'C:\\a' }) + '\n';
  const staged = stageInPhysicalDir(s.configDir, 'path-verify-test.json', payload);
  assert.equal(staged.ok, true, staged.error);
  t.after(() => {
    if (staged.fd !== undefined) {
      try { fs.closeSync(staged.fd); } catch { /* already closed */ }
    }
  });

  assert.equal(verifyStagedFile(s.configDir, staged).ok, true);

  // Tamper same-length bytes in-place: dev/ino/size stay identical, only SHA-256 changes.
  const tampered = payload.replace('C:\\\\a;C:\\\\a', 'C:\\\\b;C:\\\\b');
  assert.notEqual(tampered, payload);
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(payload));
  fs.writeFileSync(staged.filePath, tampered, 'utf8');
  const badHash = verifyStagedFile(s.configDir, staged);
  assert.equal(badHash.ok, false);
  assert.match(badHash.error || '', /changed or vanished/);

  // Delete staged file: must fail (never silently succeed on ENOENT).
  fs.unlinkSync(staged.filePath);
  const missing = verifyStagedFile(s.configDir, staged);
  assert.equal(missing.ok, false);
  assert.match(missing.error || '', /changed or vanished/);
});

test('Windows User PATH fixer aborts without writing registry when staged record content is tampered before commit', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  let stagedFileSeen = null;
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => {
      stagedFileSeen = targetPaths[0];
      const orig = fs.readFileSync(stagedFileSeen, 'utf8');
      const tampered = orig.replace('C:\\\\a;C:\\\\a', 'C:\\\\z;C:\\\\z');
      assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(orig), 'same-size in-place tamper');
      fs.writeFileSync(stagedFileSeen, tampered, 'utf8');
      return { ok: true, snapshot: { id: 'mock-snap-tampered', entries: [] } };
    },
  });
  assert.ok(stagedFileSeen, 'backup hook observed staged PATH record');
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /staged PATH record changed or vanished/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run after staged content tamper');
});

test('Windows User PATH fixer aborts without writing registry when staged record vanishes before commit', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => {
      fs.unlinkSync(targetPaths[0]);
      return { ok: true, snapshot: { id: 'mock-snap-deleted', entries: [] } };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /staged PATH record changed or vanished/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run when staged record vanished');
});

test('Windows User PATH fixer aborts without writing registry when backup snapshot entry hash does not match staged record', async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32',
    winUserPathAdapter: adapter,
    configDir: s.configDir,
    statFn: isDir,
    env: {},
    createBackup: (_action, targetPaths) => ({
      ok: true,
      snapshot: {
        id: 'mock-snap-bad-hash',
        entries: [{ path: targetPaths[0], kind: 'file', sha256: '0'.repeat(64) }],
      },
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'failed');
  assert.match(res.error || '', /verified PATH record hash/i);
  assert.deepEqual(adapter.calls.writes, [], 'registry write must never run on snapshot hash mismatch');
});

// ── 3. Positive-path end-to-end backup + write through a cross-directory symlinked config ──────

test('end-to-end CLI config write through a dotfiles symlink under HOME creates a verified backup and updates the target', (t) => {
  const s = sandbox(t);
  const dotfilesDir = path.join(s.homeDir, 'dotfiles');
  fs.mkdirSync(dotfilesDir, { recursive: true });
  const realTarget = path.join(dotfilesDir, 'hm-config.json');
  const initialContent = '{"theme":"nord","mouse":false}\n';
  fs.writeFileSync(realTarget, initialContent, { mode: 0o600 });
  const configLink = path.join(s.configDir, 'config.json');
  if (!trySymlink(realTarget, configLink, 'file')) {
    return t.skip('file symlink privilege unavailable');
  }

  const run = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { saveConfig } from ${JSON.stringify(pathToFileURL(path.join(HERE, '..', '..', 'src', 'api.js')).href)};
       const res = await saveConfig({ theme: 'dracula' }, { configDir: process.env.HM_CONFIG_DIR });
       console.log(JSON.stringify(res));`,
    ],
    {
      cwd: s.root,
      env: s.env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
    },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const res = JSON.parse(run.stdout);
  assert.equal(res.ok, true, res.error?.message);
  assert.ok(res.data.backupId, 'saveConfig created a pre-save backup snapshot');
  assert.equal(res.data.backupWarning, undefined);
  assert.equal(fs.lstatSync(configLink).isSymbolicLink(), true, 'config.json stays a symlink');
  const updated = JSON.parse(fs.readFileSync(realTarget, 'utf8'));
  assert.equal(updated.theme, 'dracula');
  assert.equal(updated.mouse, false);

  const snap = getBackupSnapshot(res.data.backupId, s.opts);
  assert.equal(snap.ok, true);
  assert.equal(
    snap.snapshot.entries.some(
      (e) => e.kind === 'file' && e.path === realTarget && e.sha256 === sha(Buffer.from(initialContent)),
    ),
    true,
    'backup snapshot captured the exact pre-save symlink target bytes',
  );
});

// ── 4. hm backup verify repair hint for non-quarantinable and mixed manifests ──────────────────

test('hm backup verify suppresses --repair hint when the only manifest issue is oversized', (t) => {
  const { s, one } = storeWithTwoSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, pad: 'x'.repeat(MAX_MANIFEST_BYTES) }));

  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /too large to check; left in place/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'must not suggest --repair for oversized-only manifest');
  assert.doesNotMatch(cli.stderr, /fix their permissions/);
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked while oversized manifest remains active');
});

test('hm backup verify clarifies which manifests --repair will leave untouched in mixed stores', (t) => {
  const { s, one, two } = storeWithTwoSnapshots(t);
  const futureManifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  const parsedOne = JSON.parse(fs.readFileSync(futureManifest, 'utf8'));
  fs.writeFileSync(futureManifest, JSON.stringify({ ...parsedOne, schema: BACKUP_SCHEMA_VERSION + 1 }));

  const corruptManifest = path.join(s.store, 'snapshots', `${two.id}.json`);
  fs.writeFileSync(corruptManifest, '{not valid json');

  const check = runHm(['backup', 'verify'], s);
  assert.equal(check.status, 1, check.stdout + check.stderr);
  assert.match(check.stderr, /hm backup verify --repair/, 'still offers --repair for the malformed manifest');
  assert.match(check.stderr, /1 malformed manifest\(s\)/);
  assert.match(check.stderr, /1 newer-schema, oversized, or unreadable manifest\(s\) will be left in place/);
  assert.doesNotMatch(check.stderr, /so prune and GC run again/, 'must not promise prune/GC will resume when non-quarantinable manifests remain');

  const repaired = runHm(['backup', 'verify', '--repair'], s);
  assert.equal(repaired.status, 1, 'store remains unhealthy because the future-schema manifest stays active');
  assert.match(repaired.stderr, /quarantined to/);
  assert.match(repaired.stderr, /written by a newer hm; left in place/);
  assert.equal(fs.existsSync(corruptManifest), false, 'malformed manifest was quarantined');
  assert.equal(fs.existsSync(futureManifest), true, 'future-schema manifest stayed active');
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC remains blocked by the active future-schema manifest');
});

test('hm backup verify suppresses --repair hint when the only manifest issue is a transient permission error', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, one } = storeWithTwoSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${one.id}.json`);
  fs.chmodSync(manifest, 0o000);
  t.after(() => {
    try { fs.chmodSync(manifest, 0o600); } catch { /* cleanup */ }
  });

  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /fix their permissions/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'must not suggest --repair for permission-error-only manifest');
});
