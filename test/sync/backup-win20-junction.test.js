// Windows Node 20 directory junction detection via lstat (#1166).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createBackupSnapshot,
  createBackupSnapshotAsync,
  discoverBackupTargetsDetailed,
  discoverBackupTargetsDetailedAsync,
  exactFsKey,
  getBackupSnapshot,
} from '../../src/backup.js';
import { planExactRestoreRemovals, planExactRestoreRemovalsAsync } from '../../src/backup-exact-restore.js';
import { createDirRemoteAdapter } from '../../src/backup-remote-dir.js';
import { classifyDirentAsync, classifyDirentSync } from '../../src/dirent-kind.js';
import { attachDiskFootprints, attachDiskFootprintsAsync, buildDataDirMap } from '../../src/sessions.js';
import { actOnLargeSkill } from '../../src/skill-size-actions.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REAL_PLATFORM = process.platform;
const DIR_LINK_TYPE = REAL_PLATFORM === 'win32' ? 'junction' : 'dir';

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function createSandbox(t, prefix = 'hm-1166-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(configDir, 'backups');
  const outsideDir = path.join(root, 'outside');
  for (const d of [homeDir, configDir, backupDir, outsideDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const opts = {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome: path.join(homeDir, '.config'),
    appData: path.join(homeDir, 'AppData', 'Roaming'),
    localAppData: path.join(homeDir, 'AppData', 'Local'),
    skipShellProfiles: true,
    skipStatuslineScripts: true,
  };
  return { root, homeDir, configDir, backupDir, outsideDir, opts };
}

function tryCreateDirLink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, DIR_LINK_TYPE);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return false;
    throw err;
  }
}

/**
 * Simulate Windows Node 20 runtime behavior:
 * - `process.platform === 'win32'`
 * - `fs.opendirSync`, `fs.promises.opendir`, and `fs.readdirSync(..., { withFileTypes: true })`
 *   report directory symlinks / dangling directory links as `isDirectory() === true` and
 *   `isSymbolicLink() === false`, matching libuv/Node 20 behavior for NTFS junctions.
 */
function installWin20JunctionSimulation(t) {
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const origOpendirSync = fs.opendirSync;
  const origOpendir = fs.promises.opendir;
  const origReaddirSync = fs.readdirSync;
  const origLstatSync = fs.lstatSync;
  const origStatSync = fs.statSync;

  const restorePlatform = () => {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
  };
  t.after(restorePlatform);
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });

  const maskDirent = (dirPath, ent) => {
    if (!ent || typeof ent === 'string') return ent;
    const full = path.join(dirPath, ent.name);
    let lst;
    try {
      lst = origLstatSync.call(fs, full);
    } catch {
      return ent;
    }
    if (!lst.isSymbolicLink()) return ent;
    let targetIsFile = false;
    try {
      targetIsFile = origStatSync.call(fs, full).isFile();
    } catch {
      targetIsFile = false;
    }
    if (targetIsFile) return ent;
    return {
      name: ent.name,
      parentPath: ent.parentPath,
      path: ent.path,
      isDirectory: () => true,
      isSymbolicLink: () => false,
      isFile: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
      isFIFO: () => false,
      isSocket: () => false,
    };
  };

  t.mock.method(fs, 'opendirSync', (dirPath, ...args) => {
    const d = origOpendirSync.call(fs, dirPath, ...args);
    const origReadSync = d.readSync.bind(d);
    d.readSync = () => {
      const ent = origReadSync();
      return ent ? maskDirent(dirPath, ent) : null;
    };
    return d;
  });

  t.mock.method(fs.promises, 'opendir', async (dirPath, ...args) => {
    const d = await origOpendir.call(fs.promises, dirPath, ...args);
    const origRead = d.read.bind(d);
    d.read = async () => {
      const ent = await origRead();
      return ent ? maskDirent(dirPath, ent) : null;
    };
    return d;
  });

  t.mock.method(fs, 'readdirSync', (dirPath, options) => {
    const res = origReaddirSync.call(fs, dirPath, options);
    if (options && typeof options === 'object' && options.withFileTypes && Array.isArray(res)) {
      return res.map((ent) => maskDirent(dirPath, ent));
    }
    return res;
  });

  return restorePlatform;
}

test('#1305 footprint walkers skip junctions reported as directories but count real siblings', async (t) => {
  const { homeDir, outsideDir } = createSandbox(t);
  writeFileEnsure(path.join(outsideDir, 'private'), 'outside');
  writeFileEnsure(path.join(homeDir, 'local', 'data'), 'abc');
  if (!tryCreateDirLink(outsideDir, path.join(homeDir, 'conversations'))) return t.skip('directory links unavailable');
  installWin20JunctionSimulation(t);
  const dataDirMap = { agy: { dataDirs: [homeDir], cacheDirs: [homeDir] } };
  for (const scan of [attachDiskFootprints, attachDiskFootprintsAsync]) {
    const row = { id: 'agy' };
    await scan([row], { dataDirMap });
    assert.equal(row.dataBytes, 3);
    assert.equal(row.cacheBytes, 3);
    assert.equal(row.diskFootprintEntries, 3);
    assert.deepEqual(row.topDataSubdirs, [{ name: 'local', sizeBytes: 3 }]);
  }
});

test('#1305 standalone and capped cache probes never reopen a skipped junction', async (t) => {
  const { homeDir, outsideDir } = createSandbox(t);
  writeFileEnsure(path.join(outsideDir, 'cache', 'data'), 'outside');
  if (!tryCreateDirLink(outsideDir, path.join(homeDir, '.pi', 'agent'))) return t.skip('directory links unavailable');
  installWin20JunctionSimulation(t);
  const dataDirMap = buildDataDirMap({ homeDir });
  for (const scan of [attachDiskFootprints, attachDiskFootprintsAsync]) {
    for (const maxEntriesPerHarness of [10, 1]) {
      const row = { id: 'pi' };
      await scan([row], { dataDirMap, maxEntriesPerHarness });
      assert.equal(row.diskFootprintCapped, maxEntriesPerHarness === 1);
      assert.equal(row.dataBytes, 0);
      assert.equal(row.cacheBytes, 0);
      assert.deepEqual(row.cacheDirs, []);
    }
  }
});

test('#1166 unit: classifyDirentSync and classifyDirentAsync detect Windows Node 20 junctions and edge cases', async () => {
  const junctionDirent = {
    isDirectory: () => true,
    isSymbolicLink: () => false,
    isFile: () => false,
  };
  const realDirDirent = {
    isDirectory: () => true,
    isSymbolicLink: () => false,
    isFile: () => false,
  };
  const fileDirent = {
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFile: () => true,
  };
  const symDirent = {
    isDirectory: () => false,
    isSymbolicLink: () => true,
    isFile: () => false,
  };
  const unknownDirent = {
    isDirectory: () => false,
    isSymbolicLink: () => false,
    isFile: () => false,
  };

  let lstatCalls = 0;
  const symStat = { isSymbolicLink: () => true, isDirectory: () => true, isFile: () => false };
  const dirStat = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
  const fileStat = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };

  // 1. Windows Node 20 junction dirent (isDirectory() === true, isSymbolicLink() === false) -> lstat confirms symlink
  assert.deepEqual(
    classifyDirentSync(junctionDirent, 'C:\\Users\\dev\\.claude\\skills\\link', {
      platform: 'win32',
      lstatSync: () => { lstatCalls += 1; return symStat; },
    }),
    { isSymbolicLink: true, isDirectory: false, isFile: false }
  );
  assert.deepEqual(
    await classifyDirentAsync(junctionDirent, 'C:\\Users\\dev\\.claude\\skills\\link', {
      platform: 'win32',
      lstat: async () => { lstatCalls += 1; return symStat; },
    }),
    { isSymbolicLink: true, isDirectory: false, isFile: false }
  );
  assert.equal(lstatCalls, 2);

  // 2. Windows real directory -> lstat confirms ordinary directory
  assert.deepEqual(
    classifyDirentSync(realDirDirent, 'C:\\Users\\dev\\.claude\\skills\\real', {
      platform: 'win32',
      lstatSync: () => dirStat,
    }),
    { isSymbolicLink: false, isDirectory: true, isFile: false }
  );
  assert.deepEqual(
    await classifyDirentAsync(realDirDirent, 'C:\\Users\\dev\\.claude\\skills\\real', {
      platform: 'win32',
      lstat: async () => dirStat,
    }),
    { isSymbolicLink: false, isDirectory: true, isFile: false }
  );

  // 3. ENOENT / ENOTDIR race during lstat -> missing: true, fail-closed on isDirectory
  for (const code of ['ENOENT', 'ENOTDIR']) {
    const err = Object.assign(new Error(code), { code });
    assert.deepEqual(
      classifyDirentSync(junctionDirent, '/missing', {
        platform: 'win32',
        lstatSync: () => { throw err; },
      }),
      { isSymbolicLink: false, isDirectory: false, isFile: false, missing: true }
    );
    assert.deepEqual(
      await classifyDirentAsync(junctionDirent, '/missing', {
        platform: 'win32',
        lstat: async () => { throw err; },
      }),
      { isSymbolicLink: false, isDirectory: false, isFile: false, missing: true }
    );
  }

  // 4. EACCES error during lstat -> fail-closed with error property, never isDirectory: true
  const permErr = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const syncPermRes = classifyDirentSync(junctionDirent, '/denied', {
    platform: 'win32',
    lstatSync: () => { throw permErr; },
  });
  assert.equal(syncPermRes.isSymbolicLink, false);
  assert.equal(syncPermRes.isDirectory, false);
  assert.equal(syncPermRes.isFile, false);
  assert.equal(syncPermRes.error, permErr);

  const asyncPermRes = await classifyDirentAsync(junctionDirent, '/denied', {
    platform: 'win32',
    lstat: async () => { throw permErr; },
  });
  assert.equal(asyncPermRes.isSymbolicLink, false);
  assert.equal(asyncPermRes.isDirectory, false);
  assert.equal(asyncPermRes.isFile, false);
  assert.equal(asyncPermRes.error, permErr);

  // 5. DT_UNKNOWN on POSIX falls back to lstat
  assert.deepEqual(
    classifyDirentSync(unknownDirent, '/tmp/unknown', {
      platform: 'linux',
      lstatSync: () => fileStat,
    }),
    { isSymbolicLink: false, isDirectory: false, isFile: true }
  );
  assert.deepEqual(
    await classifyDirentAsync(unknownDirent, '/tmp/unknown', {
      platform: 'linux',
      lstat: async () => symStat,
    }),
    { isSymbolicLink: true, isDirectory: false, isFile: false }
  );

  // 6. Zero lstat calls for POSIX directories, Windows regular files, and already-flagged symlinks
  let unexpectedLstat = 0;
  const failIfCalled = () => { unexpectedLstat += 1; return dirStat; };
  const failIfCalledAsync = async () => { unexpectedLstat += 1; return dirStat; };
  assert.deepEqual(
    classifyDirentSync(realDirDirent, '/tmp/dir', { platform: 'linux', lstatSync: failIfCalled }),
    { isSymbolicLink: false, isDirectory: true, isFile: false }
  );
  assert.deepEqual(
    await classifyDirentAsync(realDirDirent, '/tmp/dir', { platform: 'darwin', lstat: failIfCalledAsync }),
    { isSymbolicLink: false, isDirectory: true, isFile: false }
  );
  assert.deepEqual(
    classifyDirentSync(fileDirent, 'C:\\file.txt', { platform: 'win32', lstatSync: failIfCalled }),
    { isSymbolicLink: false, isDirectory: false, isFile: true }
  );
  assert.deepEqual(
    await classifyDirentAsync(fileDirent, 'C:\\file.txt', { platform: 'win32', lstat: failIfCalledAsync }),
    { isSymbolicLink: false, isDirectory: false, isFile: true }
  );
  assert.deepEqual(
    classifyDirentSync(symDirent, 'C:\\link', { platform: 'win32', lstatSync: failIfCalled }),
    { isSymbolicLink: true, isDirectory: false, isFile: false }
  );
  assert.deepEqual(
    await classifyDirentAsync(symDirent, 'C:\\link', { platform: 'win32', lstat: failIfCalledAsync }),
    { isSymbolicLink: true, isDirectory: false, isFile: false }
  );
  assert.equal(unexpectedLstat, 0);
});

test('#1166 discovery: simulated Windows Node 20 junction dirents capture safe skills and block outside-root and ~/.ssh hops (sync & async)', async (t) => {
  const sb = createSandbox(t, 'hm-1166-disc-');
  const customSkillReal = path.join(sb.homeDir, 'my-skills', 'custom-linked');
  const customSkillFile = writeFileEnsure(path.join(customSkillReal, 'SKILL.md'), '# Linked Skill\n');
  const claudeSkillsDir = path.join(sb.homeDir, '.claude', 'skills');
  fs.mkdirSync(claudeSkillsDir, { recursive: true });

  const goodLink = path.join(claudeSkillsDir, 'custom-linked');
  const outsideSkill = path.join(sb.outsideDir, 'evil-skill');
  writeFileEnsure(path.join(outsideSkill, 'SKILL.md'), '# Outside\n');
  const evilLink = path.join(claudeSkillsDir, 'evil-linked');

  const sshDir = path.join(sb.homeDir, '.ssh');
  const sshKey = writeFileEnsure(path.join(sshDir, 'id_ed25519'), 'PRIVATE\n');
  const authLink = path.join(claudeSkillsDir, 'auth-linked');

  const ordinaryDir = path.join(sb.homeDir, 'ordinary-box', 'sub');
  const ordinaryFile = writeFileEnsure(path.join(ordinaryDir, 'SKILL.md'), '# Secret\n');
  const parentAlias = path.join(sb.homeDir, 'parent-alias');
  const chainedSshLink = path.join(sb.homeDir, '.codex', 'skills', 'via-ssh-hop');
  const sshHopTarget = path.join(sb.homeDir, '.config', 'ssh-proxy');
  writeFileEnsure(path.join(sshHopTarget, 'dummy'), 'x');

  // Create links BEFORE enabling process.platform = 'win32'
  if (
    !tryCreateDirLink(customSkillReal, goodLink) ||
    !tryCreateDirLink(outsideSkill, evilLink) ||
    !tryCreateDirLink(sshDir, authLink) ||
    !tryCreateDirLink(sshDir, parentAlias) ||
    !tryCreateDirLink(path.join(parentAlias, 'id_ed25519'), path.join(claudeSkillsDir, 'hop-file'))
  ) {
    return t.skip('symlink/junction privilege unavailable');
  }
  // Remove hop-file (it was a file link test check) and create a directory link through parentAlias -> .ssh
  fs.rmSync(path.join(claudeSkillsDir, 'hop-file'), { force: true });
  const nestedInSsh = path.join(sshDir, 'nested-skill');
  writeFileEnsure(path.join(nestedInSsh, 'SKILL.md'), '# Inside SSH\n');
  if (!tryCreateDirLink(path.join(parentAlias, 'nested-skill'), chainedSshLink)) {
    return t.skip('symlink/junction privilege unavailable');
  }
  assert.ok(fs.existsSync(ordinaryFile));

  installWin20JunctionSimulation(t);

  for (const [label, disc] of [
    ['sync', discoverBackupTargetsDetailed(sb.opts)],
    ['async', await discoverBackupTargetsDetailedAsync(sb.opts)],
  ]) {
    const targetPaths = new Set(disc.targets.map((x) => x.path));
    assert.ok(targetPaths.has(goodLink), `${label}: safe junctioned skill entry captured`);
    assert.ok(targetPaths.has(customSkillFile), `${label}: safe in-root junctioned skill target file captured`);
    assert.equal(targetPaths.has(evilLink), false, `${label}: outside-root junction refused`);
    assert.equal(targetPaths.has(authLink), false, `${label}: direct ~/.ssh junction refused`);
    assert.equal(targetPaths.has(sshKey), false, `${label}: ~/.ssh key never captured`);
    assert.equal(targetPaths.has(chainedSshLink), false, `${label}: parent-alias ~/.ssh junction refused`);
    assert.ok(disc.skipped.some((s) => s.path === evilLink && s.reason === 'outside-root'), `${label}: outside-root recorded`);
    assert.ok(disc.skipped.some((s) => s.path === authLink && s.reason === 'protected-auth'), `${label}: direct protected-auth recorded`);
    assert.ok(disc.skipped.some((s) => s.path === chainedSshLink && s.reason === 'protected-auth'), `${label}: hopped protected-auth recorded`);
  }
});

test('#1166 snapshots & exact-restore: simulated Windows Node 20 junctions keep capturedDirs, capture nested symlinks, and block exact descent', async (t) => {
  const sb = createSandbox(t, 'hm-1166-snap-');
  const directSkill = path.join(sb.homeDir, '.claude', 'skills', 'shared-tool');
  const directSkillFile = writeFileEnsure(path.join(directSkill, 'SKILL.md'), '# Shared\n');
  const agentSkillLink = path.join(sb.homeDir, '.agents', 'skills', 'shared-tool');

  const commandsDir = path.join(sb.homeDir, '.claude', 'commands');
  const nestedTarget = path.join(sb.homeDir, 'shared-commands', 'nested');
  const nestedTargetFile = writeFileEnsure(path.join(nestedTarget, 'cmd.md'), '# cmd\n');
  const nestedLink = path.join(commandsDir, 'nested-link');

  if (!tryCreateDirLink(directSkill, agentSkillLink) || !tryCreateDirLink(nestedTarget, nestedLink)) {
    return t.skip('symlink/junction privilege unavailable');
  }

  installWin20JunctionSimulation(t);

  for (const [label, fn] of [
    ['sync', createBackupSnapshot],
    ['async', createBackupSnapshotAsync],
  ]) {
    const snap = await fn({ ...sb.opts, trigger: 'manual' });
    assert.equal(snap.ok, true, `${label}: ${snap.error}`);
    const capturedDirs = snap.snapshot.capturedDirs || [];
    assert.equal(
      capturedDirs.includes(directSkill),
      true,
      `${label}: directly watched skill must stay in capturedDirs even after junction visit`
    );
    assert.ok(snap.snapshot.entries.some((e) => e.path === directSkillFile), `${label}: direct skill file captured`);
    assert.ok(
      snap.snapshot.entries.some((e) => e.path === nestedLink && e.kind === 'symlink'),
      `${label}: nested junction inside walked dir captured as symlink rather than descended into`
    );
    assert.equal(
      snap.snapshot.entries.some((e) => e.path === nestedTargetFile),
      false,
      `${label}: walkDirectoryBounded must not descend through nested junction`
    );

    // Exact restore planning inside commandsDir must walk commandsDir, skip nestedLink junction,
    // and never plan deletions inside the junction target (checked both via nestedLink and real target).
    const commandsEntries = snap.snapshot.entries.filter((e) => e.path.startsWith(commandsDir + path.sep));
    const linkTargetCmd = path.join(nestedLink, 'cmd.md');
    const extraCmdFile = writeFileEnsure(path.join(commandsDir, `extra-${label}.md`), '# extra\n');
    const exactCtx = {
      opts: { exact: true },
      allowedRoots: [sb.homeDir],
      storeDir: sb.backupDir,
      targetPath: commandsDir,
      verifiedPlan: commandsEntries,
      snapshotEntryKeys: new Set(commandsEntries.map((e) => exactFsKey(e.path))),
      classifyPathExclusion: () => null,
      exactFsKey,
    };
    const syncPlan = planExactRestoreRemovals({ ...snap.snapshot, entries: commandsEntries, capturedDirs: [commandsDir] }, exactCtx);
    assert.equal(syncPlan.ok, true, syncPlan.error);
    assert.deepEqual(syncPlan.capturedGroups, [commandsDir], `${label}: sync exact plan must walk commandsDir`);
    assert.ok(syncPlan.removals.some((r) => r.path === extraCmdFile), `${label}: sync exact plan finds regular extra file`);
    assert.equal(syncPlan.removals.some((r) => r.path === linkTargetCmd || r.path === nestedTargetFile), false, `${label}: sync exact plan must not enter junction`);

    const asyncPlan = await planExactRestoreRemovalsAsync({ ...snap.snapshot, entries: commandsEntries, capturedDirs: [commandsDir] }, exactCtx);
    assert.equal(asyncPlan.ok, true, asyncPlan.error);
    assert.deepEqual(asyncPlan.capturedGroups, [commandsDir], `${label}: async exact plan must walk commandsDir`);
    assert.ok(asyncPlan.removals.some((r) => r.path === extraCmdFile), `${label}: async exact plan finds regular extra file`);
    assert.equal(asyncPlan.removals.some((r) => r.path === linkTargetCmd || r.path === nestedTargetFile), false, `${label}: async exact plan must not enter junction`);
    fs.rmSync(extraCmdFile, { force: true });
  }
});

test('#1166 skill-size & remote-dir: simulated Windows Node 20 junction dirents preserve external checkout and fail closed on remote dir', async (t) => {
  const sb = createSandbox(t, 'hm-1166-size-remote-');
  const extSkill = path.join(sb.outsideDir, 'checkout', 'ext-big');
  const extSkillFile = writeFileEnsure(
    path.join(extSkill, 'SKILL.md'),
    '---\nname: ext-big\ndescription: Large external skill\n---\n' + 'Check modules.\n'.repeat(520)
  );
  const extLink = path.join(sb.homeDir, '.agents', 'skills', 'ext-big');
  const agentsLock = path.join(sb.homeDir, '.agents', '.skill-lock.json');
  writeFileEnsure(agentsLock, JSON.stringify({ skills: { 'ext-big': { version: '1' } } }));

  const remoteRoot = path.join(sb.root, 'remote-dir');
  const remoteOutside = path.join(sb.outsideDir, 'remote-escape');
  writeFileEnsure(path.join(remoteOutside, 'leak.json'), '{"secret":true}\n');
  const remoteJunction = path.join(remoteRoot, 'machines', 'm1');

  if (!tryCreateDirLink(extSkill, extLink) || !tryCreateDirLink(remoteOutside, remoteJunction)) {
    return t.skip('symlink/junction privilege unavailable');
  }

  installWin20JunctionSimulation(t);

  // 1. skill-size-actions removalFor sees extLink as a link (not canonical dir), removes only the link, and records kind: 'symlink'
  const remRes = await actOnLargeSkill('remove', 'ext-big', null, {
    homeDir: sb.homeDir,
    localAppData: sb.opts.localAppData,
    cwd: sb.root,
    backupDir: sb.backupDir,
    dryRun: false,
  });
  assert.equal(remRes.ok, true, remRes.error);
  assert.ok(remRes.backupId);
  assert.equal(fs.lstatSync(extLink, { throwIfNoEntry: false }), undefined, 'junction link must be removed');
  assert.ok(fs.existsSync(extSkillFile), 'external checkout target must stay intact');
  const snap = getBackupSnapshot(remRes.backupId, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(snap.ok, true, snap.error);
  const normalizeLinkTarget = (raw) => {
    const resolved = path.resolve(path.dirname(extLink), String(raw).replace(/^\\\\\?\\/, ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  assert.ok(
    snap.snapshot.entries.some(
      (e) =>
        e.kind === 'symlink' &&
        e.path === extLink &&
        typeof e.symlinkTarget === 'string' &&
        e.symlinkTarget.length > 0 &&
        normalizeLinkTarget(e.symlinkTarget) === normalizeLinkTarget(extSkill)
    ),
    'snapshot must record removed junction as kind=symlink'
  );

  // 2. backup-remote-dir adapter must refuse the junction inside remoteRoot with EINCOMPLETE
  const adapter = createDirRemoteAdapter(
    { target: remoteRoot, validateKey: (k) => k },
    { storeDir: sb.backupDir, keysDir: path.join(sb.configDir, 'keys') }
  );
  await assert.rejects(
    () => adapter.list(),
    (err) => err?.code === 'EINCOMPLETE' && /Refused symbolic link/.test(err.message)
  );
});
