import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pinSharedAncestorTimes } from './helpers/coord-ancestors.js';
import { rmTemp } from './helpers/rm-temp.js';
import { exportDotfiles, linkDotfiles, protectDotfilesSource, unlinkDotfiles } from '../src/dotfiles.js';
import { applyDoctorFix, planDoctorFix, applySkillDriftResolutions, planSkillDriftResolution } from '../src/doctor-fixers.js';
import { scanSkills } from '../src/ecosystem/skills.js';
import { CACHE_COORD_DIR_NAME } from '../src/coord-parents.js';
import { getCacheWipeLockPath } from '../src/fs-safe.js';
import { clearWindowsCoordParentCache } from '../src/windows-coord-parent.js';
import { lockWriteTarget } from '../src/atomic-stage.js';
import { getActiveRegistry, getRegistryCacheFilePath, readCachedRemoteRegistry, refreshRemoteRegistry, writeCachedRemoteRegistry } from '../src/registry.js';

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contention-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(configDir);
  return { root, homeDir, configDir, repo: path.join(root, 'repo') };
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode: 0o600 });
}

// Run the edit on the first matching temporary file, after planning and before publication.
function editDuringWrite(t, prefix, edit) {
  const open = fs.openSync;
  let edited = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!edited && typeof file === 'string' && path.basename(file).startsWith(prefix)) {
      edited = true;
      edit(file);
    }
    return open(file, ...args);
  });
  return () => assert.ok(edited, `did not reach ${prefix}`);
}

test('#657 doctor preserves a hook edited after backup and final reread', async (t) => {
  const opts = sandbox(t);
  const hook = path.join(opts.homeDir, 'hook.sh');
  write(hook, '#!/bin/sh\r\nexit 0\r\n');
  const plan = await planDoctorFix({ kind: 'hook-crlf', path: hook }, opts);
  assert.equal(plan.status, 'planned');
  const edited = editDuringWrite(t, '.hm-hook-lf.', () => write(hook, '# competing edit\n'));
  const result = await applyDoctorFix(plan, {
    ...opts,
    createBackup: (_action, paths) => ({ ok: true, snapshot: { id: 'original', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  edited();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /changed/i);
  assert.equal(fs.readFileSync(hook, 'utf8'), '# competing edit\n');
});

test('#657 a concurrent dotfiles state change survives a link operation', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), '# rules\n');
  const statePath = path.join(opts.configDir, 'dotfiles-state.json');
  write(statePath, '{}\n');
  const replacement = '{"entries":{"other":{"kind":"file"}}}\n';
  const edited = editDuringWrite(t, '.dotfiles-state.', () => write(statePath, replacement));
  const result = linkDotfiles(opts.repo, { ...opts, preferCopy: true });
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(result.linked.length, 1);
  assert.equal(fs.readFileSync(statePath, 'utf8'), replacement);
  assert.equal(fs.existsSync(path.join(opts.configDir, 'dotfiles.lock')), false);
});

test('#657 export refuses a changed destination and does not publish a manifest', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.homeDir, '.claude', 'CLAUDE.md'), '# source\n');
  const target = path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md');
  write(target, '# old export\n');
  const edited = editDuringWrite(t, '.dotfiles-export.', () => write(target, '# concurrent\n'));
  const result = exportDotfiles(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), '# concurrent\n');
  assert.equal(fs.existsSync(path.join(opts.repo, 'hm-dotfiles.json')), false);
});

test('#657 dotfiles protect preserves a concurrent edit to the planned gitignore', t => {
  const opts = sandbox(t);
  const target = path.join(opts.repo, '.gitignore');
  write(target, 'dist/\n');
  const edited = editDuringWrite(t, '.dotfiles-protect.', () => write(target, 'coverage/\n'));
  const result = protectDotfilesSource(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.deepEqual(result.actions, []);
  assert.equal(fs.readFileSync(target, 'utf8'), 'coverage/\n');
});

test('#657 dotfiles protect reports the gitignore write and preserves a newly installed hook', t => {
  const opts = sandbox(t);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(opts.root, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  write(gitEnv.GIT_CONFIG_GLOBAL, '');
  execFileSync('git', ['init', '-q', opts.repo], { env: gitEnv });
  const hook = path.join(opts.repo, '.git', 'hooks', 'pre-commit');
  const edited = editDuringWrite(t, '.dotfiles-protect.', () => write(hook, '# local hook\n'));
  const result = protectDotfilesSource(opts.repo, { ...opts, hook: true, gitEnv });
  edited();
  assert.equal(result.code, 'ECONFLICT');
  const gitignore = path.join(opts.repo, '.gitignore');
  assert.deepEqual(result.actions, [{ kind: 'gitignore', path: gitignore, action: 'create' }]);
  assert.match(fs.readFileSync(gitignore, 'utf8'), /^# >>> hm dotfiles protect >>>/);
  assert.equal(fs.readFileSync(hook, 'utf8'), '# local hook\n');
});

test('#657 unlink uses the state read before backup', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), '# source\n');
  assert.equal(linkDotfiles(opts.repo, { ...opts, preferCopy: true }).ok, true);
  const statePath = path.join(opts.configDir, 'dotfiles-state.json');
  const replacement = '{"entries":{"other":{"kind":"file"}}}\n';
  const result = unlinkDotfiles({
    ...opts,
    backupFn: (_action, paths) => {
      write(statePath, replacement);
      return { ok: true, snapshot: { id: 'original', entries: paths.map((file) => ({ kind: 'file', path: file })) } };
    },
  });
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(statePath, 'utf8'), replacement);
  assert.equal(result.backupSnapshotId, 'original');
});

test('#657 directory export keeps the hash from the batch preflight', (t) => {
  const opts = sandbox(t);
  const skill = path.join(opts.homeDir, '.claude', 'skills', 'demo');
  for (const file of ['SKILL.md', 'z.md']) write(path.join(skill, file), '# source\n');
  const dest = path.join(opts.repo, 'skills', 'claude', 'demo');
  // Whichever file the walker publishes first, the other file was absent during preflight.
  let competitor;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (!competitor && path.dirname(to) === dest) {
      competitor = path.join(dest, path.basename(to) === 'SKILL.md' ? 'z.md' : 'SKILL.md');
      write(competitor, '# concurrent\n');
    }
    return link(from, to);
  });
  const result = exportDotfiles(opts.repo, opts);
  assert.ok(competitor);
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(competitor, 'utf8'), '# concurrent\n');
  assert.equal(fs.existsSync(path.join(opts.repo, 'hm-dotfiles.json')), false);
});

test('#657 export checks the manifest observed before the first exported file', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.homeDir, '.claude', 'CLAUDE.md'), '# source\n');
  const manifest = path.join(opts.repo, 'hm-dotfiles.json');
  const edited = editDuringWrite(t, '.dotfiles-export.', () => write(manifest, '{"entries":[]}\n'));
  const result = exportDotfiles(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"entries":[]}\n');
  assert.equal(fs.readFileSync(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), 'utf8'), '# source\n');
});

test('#657 a directory copy leaves a competing file in place on conflict', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'skills', 'claude', 'demo', 'SKILL.md'), '# source\n');
  const target = path.join(opts.homeDir, '.claude', 'skills', 'demo', 'SKILL.md');
  const edited = editDuringWrite(t, '.dotfiles-copy.', () => write(target, '# concurrent\n'));
  const result = linkDotfiles(opts.repo, { ...opts, preferCopy: true });
  edited();
  assert.equal(result.ok, false);
  assert.equal(result.linked.length, 0);
  assert.match(result.errors[0].error, /changed/i);
  assert.equal(fs.readFileSync(target, 'utf8'), '# concurrent\n');
});

test('#657 skill sync preserves a competing manifest and skips the directory swap', async (t) => {
  const opts = sandbox(t);
  for (const [scope, version] of [['.agents', '2.0.0'], ['.claude', '1.0.0']]) {
    const dir = path.join(opts.homeDir, scope, 'skills', 'demo');
    write(path.join(dir, 'SKILL.md'), `---\nname: demo\ndescription: fixture\nversion: ${version}\n---\n`);
    write(path.join(dir, 'shared.bin'), Buffer.from([0, 1, 0, 255]));
  }
  const [skill] = scanSkills({ home: opts.homeDir, cwd: opts.homeDir });
  const plan = planSkillDriftResolution({ kind: 'skill-override', skill, path: skill.path }, { ...opts, strategy: 'copy' });
  assert.equal(plan.status, 'planned');
  let manifest;
  // The publisher chooses a random manifest name. Create that name at publication.
  for (const method of ['linkSync', 'renameSync']) {
    const publish = fs[method];
    t.mock.method(fs, method, (from, to) => {
      if (!manifest && path.basename(to).startsWith('skill-sync-manifest-')) {
        manifest = to;
        write(manifest, '{"concurrent":true}\n');
      }
      return publish(from, to);
    });
  }
  const result = await applySkillDriftResolutions([plan], opts);
  assert.ok(manifest, 'manifest publication was reached');
  assert.equal(result.results[0].status, 'failed');
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"concurrent":true}\n');
  assert.match(fs.readFileSync(path.join(opts.homeDir, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf8'), /1\.0\.0/);
});

const registryUrl = 'https://example.com/registry.json';
const registry = (id) => ({ schemaVersion: 2, utilities: [{ id, name: id }] });

test('#657 registry cache reads formatted records and legacy multi-URL wrappers', (t) => {
  const { root } = sandbox(t);
  const data = { schemaVersion: 2, skills: [{ id: 'demo', name: 'demo', skillIds: Array(50_000).fill('x') }] };
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 512 * 1024);
  assert.equal(writeCachedRemoteRegistry(data, registryUrl, 1, root), true);
  const current = getRegistryCacheFilePath(registryUrl, root);
  assert.ok(fs.statSync(current).size > 512 * 1024);
  assert.equal(readCachedRemoteRegistry(registryUrl, root).data.skills[0].skillIds.length, 50_000);

  const legacyUrl = 'https://example.com/legacy.json';
  const entries = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`https://example.com/${i}.json`, { fetchedAt: 1, data }]));
  entries[legacyUrl] = { fetchedAt: 2, data: registry('legacy') };
  const legacyPath = path.join(root, 'registry-cache.json');
  write(legacyPath, JSON.stringify({ entries }, null, 2));
  assert.ok(fs.statSync(legacyPath).size > 4 * 1024 * 1024);
  assert.equal(readCachedRemoteRegistry(legacyUrl, root).data.utilities[0].id, 'legacy');
});

test('#657 registry leaves an oversized cache record untouched', (t) => {
  const { root } = sandbox(t);
  const cachePath = getRegistryCacheFilePath(registryUrl, root);
  write(cachePath, 'x');
  fs.truncateSync(cachePath, 5 * 1024 * 1024);
  let reads = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === cachePath) reads += 1;
    return open(file, ...args);
  });
  assert.equal(readCachedRemoteRegistry(registryUrl, root), null);
  assert.equal(writeCachedRemoteRegistry(registry('replacement'), registryUrl, 2, root), false);
  assert.equal(fs.statSync(cachePath).size, 5 * 1024 * 1024);
  assert.equal(reads, 0);
});

test('#657 registry cache comparison preserves an edit after its timestamp check', (t) => {
  const opts = sandbox(t);
  const cachePath = getRegistryCacheFilePath(registryUrl, opts.root);
  assert.equal(writeCachedRemoteRegistry(registry('first'), registryUrl, 1, opts.root), true);
  const competing = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  competing.fetchedAt = 3;
  const edited = editDuringWrite(t, '.' + path.basename(cachePath).slice(0, 12) + '.', () => write(cachePath, JSON.stringify(competing)));
  assert.equal(writeCachedRemoteRegistry(registry('second'), registryUrl, 2, opts.root), false);
  edited();
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), competing);
});

function registrySandbox(t) {
  const opts = sandbox(t);
  if (process.platform === 'win32') {
    // Windows uses the account profile for wipe locks, even with a private cacheDir.
    // Other workers' lock files can invalidate the directory timestamps during a refresh.
    const user = os.userInfo();
    const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(user.homedir, 'hm-657-')));
    t.after(() => {
      clearWindowsCoordParentCache();
      rmTemp(profile);
    });
    t.mock.method(os, 'userInfo', () => ({ ...user, homedir: profile }));
    pinSharedAncestorTimes(t, profile);
  }
  const oldDir = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = opts.configDir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = oldDir;
  });
  return opts.root;
}

if (process.platform === 'win32') {
  test('#657 registry refresh uses a private Windows coordination directory', async (t) => {
    const shared = os.userInfo().homedir;
    const cacheDir = registrySandbox(t);
    const profile = os.userInfo().homedir;
    assert.notEqual(profile, shared);
    assert.equal((await startRegistryRefresh(cacheDir, 'private')()).persisted, true);
    assert.equal(path.dirname(getCacheWipeLockPath(cacheDir)), path.join(profile, CACHE_COORD_DIR_NAME));
  });
}

test('#657 registry refresh preserves a new cache populated during the fetch', async (t) => {
  const cacheDir = registrySandbox(t);
  const result = await refreshRemoteRegistry({
    force: true, offline: false, registryUrl, cacheDir,
    fetchFn: async () => {
      assert.equal(writeCachedRemoteRegistry(registry('winner'), registryUrl, 1, cacheDir), true);
      return new Response(JSON.stringify(registry('late')));
    },
  });
  assert.equal(result.stale, true, result.error);
  assert.ok(result.registry.utilities.some((u) => u.id === 'winner'));
  assert.ok(!result.registry.utilities.some((u) => u.id === 'late'));
  const cached = JSON.parse(fs.readFileSync(getRegistryCacheFilePath(registryUrl, cacheDir), 'utf8'));
  assert.equal(cached.data.utilities[0].id, 'winner');
});

function startRegistryRefresh(cacheDir, id) {
  let send;
  const response = new Promise((resolve) => { send = resolve; });
  const refresh = refreshRemoteRegistry({ force: true, offline: false, registryUrl, cacheDir, fetchFn: () => response });
  return () => {
    send(new Response(JSON.stringify(registry(id))));
    return refresh;
  };
}

test('#657 a busy registry commit lock keeps the fetched data in memory until a retry can save it', async (t) => {
  const cacheDir = registrySandbox(t);
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const original = fs.readFileSync(file, 'utf8');
  const release = lockWriteTarget(file);
  try {
    const result = await startRegistryRefresh(cacheDir, 'fetched')();
    assert.equal(result.ok, true);
    assert.equal(result.cacheBusy, true);
    assert.equal(result.cached, false);
    assert.equal(result.persisted, false);
    assert.ok(!result.stale);
    assert.ok(result.registry.utilities.some(item => item.id === 'fetched'));
    assert.equal(result.status.cacheFile, null);
    assert.ok(getActiveRegistry({ registryUrl, cacheDir }).utilities.some(item => item.id === 'fetched'));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally {
    release();
  }
  assert.equal((await startRegistryRefresh(cacheDir, 'fetched')()).persisted, true);
  assert.equal(readCachedRemoteRegistry(registryUrl, cacheDir).data.utilities[0].id, 'fetched');
});

test('#657 registry refresh recognizes a competing record even when its commit lock stays busy', async (t) => {
  const cacheDir = registrySandbox(t);
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const external = JSON.parse(fs.readFileSync(file, 'utf8'));
  external.data.utilities[0].id = 'external';
  const bytes = JSON.stringify(external);
  const edited = editDuringWrite(t, '.' + path.basename(file).slice(0, 12) + '.', () => write(file, bytes));
  const release = lockWriteTarget(file);
  try {
    const result = await startRegistryRefresh(cacheDir, 'fetched')();
    edited();
    assert.equal(result.stale, true);
    assert.equal(result.persisted, false);
    assert.ok(!result.cacheBusy);
    assert.ok(result.registry.utilities.some(item => item.id === 'external'));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  } finally {
    release();
  }
});

for (const first of ['older', 'newer']) {
  test(`#657 overlapping registry refreshes keep the newer request when the ${first} finishes first`, async (t) => {
    const cacheDir = registrySandbox(t);
    assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
    const older = startRegistryRefresh(cacheDir, 'older');
    const newer = startRegistryRefresh(cacheDir, 'newer');
    if (first === 'older') {
      assert.equal((await older()).persisted, true);
      assert.equal((await newer()).persisted, true);
    } else {
      assert.equal((await newer()).persisted, true);
      const late = await older();
      assert.equal(late.stale, true);
      assert.equal(late.persisted, false);
      assert.ok(late.registry.utilities.some((item) => item.id === 'newer'));
    }
    assert.equal(readCachedRemoteRegistry(registryUrl, cacheDir).data.utilities[0].id, 'newer');
  });
}

test('#657 a newer refresh preserves an outside edit to the older refresh result', async (t) => {
  const cacheDir = registrySandbox(t);
  const older = startRegistryRefresh(cacheDir, 'older');
  const newer = startRegistryRefresh(cacheDir, 'newer');
  assert.equal((await older()).persisted, true);

  const cachePath = getRegistryCacheFilePath(registryUrl, cacheDir);
  const edited = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  edited.data.utilities[0].name = 'Outside edit';
  const bytes = JSON.stringify(edited, null, 2);
  write(cachePath, bytes);

  const result = await newer();
  assert.equal(result.stale, true);
  assert.equal(result.persisted, false);
  assert.equal(fs.readFileSync(cachePath, 'utf8'), bytes);
  assert.equal(result.registry.utilities.find((item) => item.id === 'older')?.name, 'Outside edit');
});

test('#657 registry refresh reports no cached result after concurrent removal', async (t) => {
  const cacheDir = registrySandbox(t);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const finish = startRegistryRefresh(cacheDir, 'fetched');
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  fs.unlinkSync(file);
  const result = await finish();
  assert.equal(result.stale, true);
  assert.equal(result.cached, false);
  assert.equal(result.persisted, false);
  assert.ok(!result.registry.utilities.some(item => item.id === 'fetched'));
  assert.equal(fs.existsSync(file), false);
});

test('#657 directory export scans each destination directory for abandoned stages once', t => {
  const opts = sandbox(t);
  const src = path.join(opts.homeDir, '.claude', 'skills', 'demo');
  const dest = path.join(opts.repo, 'skills', 'claude', 'demo');
  const names = ['SKILL.md', 'a.md', 'b.md', 'c.md'];
  for (const name of names) write(path.join(src, name), name + '\n');
  const readDir = fs.readdirSync;
  let scans = 0;
  const fsOps = {
    ...fs,
    readdirSync(dir, options) {
      if (dir === dest && options?.withFileTypes) scans++;
      return readDir(dir, options);
    },
  };
  const result = exportDotfiles(opts.repo, { ...opts, fsOps });
  assert.equal(result.ok, true, result.error);
  assert.equal(scans, 1);
  for (const name of names) assert.equal(fs.readFileSync(path.join(dest, name), 'utf8'), name + '\n');
});
