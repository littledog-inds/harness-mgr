import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { parsePosixPathAssignment } from '../../src/doctor/posix-path-profiles.js';
import { planDoctorFix, planDoctorFixes } from '../../src/doctor-fixers.js';
import { addDirToUserPath, resolveUserPathProfile } from '../../src/updater.js';
import { IS_WIN } from '../../src/platform.js';
import { rmTemp } from '../helpers/rm-temp.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-917-'));
  t.after(() => rmTemp(dir));
  return dir;
}

function offPathHarness(dir, id = 'opencode', name = 'OpenCode') {
  return {
    harnesses: [
      {
        id,
        name,
        installed: true,
        inPath: false,
        activeDir: dir,
        activePath: path.posix.join(dir, id),
        addToPathAction: { dir },
      },
    ],
  };
}

test('#917 detects already-saved unquoted ~/.zshrc export PATH=...:$PATH and downgrades to path-pending-restart', async (t) => {
  const home = tempDir(t);
  const posixHome = '/Users/tester';
  const dir = `${posixHome}/.opencode/bin`;
  fs.writeFileSync(path.join(home, '.zshrc'), `# opencode\nexport PATH=${dir}:$PATH\n`, 'utf8');

  const diag = runDoctorDiagnostics({
    ...offPathHarness(dir),
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'darwin',
    env: { HOME: posixHome, SHELL: '/bin/zsh' },
    pathEnv: '/usr/bin:/bin',
  });

  const item = diag.items.find((it) => it.key === 'path:opencode');
  assert.ok(item, 'expected path:opencode diagnostic item');
  assert.equal(item.kind, 'path-pending-restart');
  assert.equal(item.severity, 'info');
  assert.equal(item.fixTier, 'manual-guided');
  assert.deepEqual(item.actions, []);
  assert.match(item.title, /pending shell restart/);

  // safe-auto fix planner must NOT plan a duplicate PATH mutation
  const plans = await planDoctorFixes({ items: diag.items }, { safeOnly: true, platform: 'darwin' });
  assert.deepEqual(plans.planned, []);
  assert.equal(plans.skipped.some((s) => s.key === 'path:opencode'), true);
});

test('#917 checks ~/.zshrc, ~/.zprofile, ~/.bashrc, and ~/.profile across quoting and $HOME/~/expanded forms', async (t) => {
  const posixHome = '/home/tester';
  const dir = `${posixHome}/.opencode/bin`;
  const spaceDir = `${posixHome}/my tools/bin`;
  const quoteDir = "/opt/agent's bin";

  const cases = [
    { label: 'zsh ~/.zprofile unquoted expanded', shell: '/bin/zsh', profile: '.zprofile', targetDir: dir, line: `export PATH=${dir}:$PATH` },
    { label: 'zsh ~/.zshrc double-quoted $HOME prepend', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin:$PATH"' },
    { label: 'zsh ~/.zshrc double-quoted ${HOME} append', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="${PATH}:${HOME}/.opencode/bin"' },
    { label: 'zsh ~/.zshrc conditional ${PATH:+:$PATH}', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin${PATH:+:$PATH}"' },
    { label: 'zsh ~/.zshrc unquoted tilde prepend', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH=~/.opencode/bin:$PATH' },
    { label: 'zsh ~/.zshrc unquoted tilde append', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$PATH":~/.opencode/bin' },
    { label: 'zsh ~/.zshrc trailing slash and inline comment', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: `export PATH=${dir}/:$PATH # installer` },
    { label: 'bash ~/.bashrc unquoted expanded (WSL)', shell: '/bin/bash', profile: '.bashrc', targetDir: dir, line: `export PATH=${dir}:$PATH` },
    { label: 'bash ~/.profile Ubuntu indented PATH without export', shell: '/bin/bash', profile: '.profile', targetDir: dir, line: 'if [ -d "$HOME/.opencode/bin" ]; then\n  PATH="$HOME/.opencode/bin:$PATH"\nfi' },
    { label: 'sh ~/.profile single-quoted append', shell: '/bin/sh', profile: '.profile', targetDir: quoteDir, line: `export PATH="$PATH":'/opt/agent'\\''s bin'` },
    { label: 'dash ~/.profile double-quoted spaces', shell: '/bin/dash', profile: '.profile', targetDir: spaceDir, line: 'export PATH="$PATH:$HOME/my tools/bin"' },
    { label: 'unset SHELL checks ~/.zprofile', shell: '', profile: '.zprofile', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin:$PATH"' },
  ];

  for (const tc of cases) {
    const home = tempDir(t);
    fs.writeFileSync(path.join(home, tc.profile), `${tc.line}\n`, 'utf8');
    const diag = runDoctorDiagnostics({
      ...offPathHarness(tc.targetDir),
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: 'linux',
      env: { HOME: posixHome, ...(tc.shell ? { SHELL: tc.shell } : {}) },
      pathEnv: '/usr/bin:/bin',
    });
    const item = diag.items.find((it) => it.key === 'path:opencode');
    assert.equal(item?.kind, 'path-pending-restart', tc.label);
    assert.equal(item?.fixTier, 'manual-guided', tc.label);
  }
});

test('#917 keeps path (safe-auto) when profile entry is commented, literal single-quoted var, unknown var, or unrelated', (t) => {
  const posixHome = '/Users/tester';
  const dir = `${posixHome}/.opencode/bin`;
  const negatives = [
    { label: 'commented out export', content: `# export PATH=${dir}:$PATH\n` },
    { label: 'single-quoted literal $HOME', content: `export PATH='$HOME/.opencode/bin':"$PATH"\n` },
    { label: 'single-quoted literal tilde', content: `export PATH='~/.opencode/bin':"$PATH"\n` },
    { label: 'unknown env var', content: 'export PATH="$OTHER_HOME/.opencode/bin:$PATH"\n' },
    { label: 'different directory', content: `export PATH=${posixHome}/.other/bin:$PATH\n` },
    { label: 'unterminated quote', content: `export PATH="${dir}:$PATH\n` },
    { label: 'command-prefix PATH assignment', content: `PATH=${dir}:$PATH some-cmd --flag\n` },
  ];

  for (const tc of negatives) {
    const home = tempDir(t);
    fs.writeFileSync(path.join(home, '.zshrc'), tc.content, 'utf8');
    const diag = runDoctorDiagnostics({
      ...offPathHarness(dir),
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: 'darwin',
      env: { HOME: posixHome, SHELL: '/bin/zsh' },
      pathEnv: '/usr/bin:/bin',
    });
    const item = diag.items.find((it) => it.key === 'path:opencode');
    assert.equal(item?.kind, 'path', tc.label);
    assert.equal(item?.fixTier, 'safe-auto', tc.label);
  }

  // A command-prefix PATH=... cmd must not wipe earlier saved PATH entries
  const home = tempDir(t);
  fs.writeFileSync(
    path.join(home, '.zshrc'),
    `export PATH=${dir}:$PATH\nPATH=/usr/bin:/bin env\n`,
    'utf8'
  );
  const diag = runDoctorDiagnostics({
    ...offPathHarness(dir),
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'darwin',
    env: { HOME: posixHome, SHELL: '/bin/zsh' },
    pathEnv: '/usr/bin:/bin',
  });
  assert.equal(diag.items.find((it) => it.key === 'path:opencode')?.kind, 'path-pending-restart');
});

test('#917 parsePosixPathAssignment handles mixed quoting, ${PATH:+$PATH:}, and multi-entry PATH lines', () => {
  const home = '/home/tester';
  assert.deepEqual(parsePosixPathAssignment('/a/b:$HOME/.local/bin:~/.opencode/bin:$PATH', home), {
    entries: ['/a/b', '/home/tester/.local/bin', '/home/tester/.opencode/bin'],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.deepEqual(parsePosixPathAssignment('"${PATH:+$PATH:}$HOME/.opencode/bin"', home), {
    entries: ['/home/tester/.opencode/bin'],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.deepEqual(parsePosixPathAssignment('"$PATH":\'/opt/a\'\\\'\'b/bin\'', home), {
    entries: ["/opt/a'b/bin"],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.equal(parsePosixPathAssignment('"/unterminated:$PATH', home), null);
});

test('#917 resolveUserPathProfile targets ~/.profile for sh and dash, and addDirToUserPath appends instead of prepending', async (t) => {
  const home = tempDir(t);
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/sh' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/dash' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/ksh' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/zsh' } }).profilePath, path.join(home, '.zshrc'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/bash' } }).profilePath, path.join(home, '.bashrc'));
  assert.equal(resolveUserPathProfile({ isWin: true, homeDir: home, env: { SHELL: '/bin/sh' } }), null);

  if (IS_WIN) return;

  for (const shell of ['/bin/sh', '/bin/dash']) {
    const shHome = tempDir(t);
    const binDir = path.join(shHome, '.opencode', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = '/usr/bin:/bin';
      const lines = [];
      const res = await addDirToUserPath(binDir, (line) => lines.push(line), {
        homeDir: shHome,
        env: { SHELL: shell },
      });
      assert.equal(res.ok, true, lines.join('\n'));
      const profilePath = path.join(shHome, '.profile');
      assert.equal(fs.existsSync(profilePath), true, `${shell} must write ~/.profile`);
      assert.equal(fs.existsSync(path.join(shHome, '.bashrc')), false, `${shell} must NOT write ~/.bashrc`);
      const text = fs.readFileSync(profilePath, 'utf8');
      const quotedBinDir = `'${binDir.replace(/'/g, `'\\''`)}'`;
      assert.ok(
        text.includes(`export PATH="$PATH":${quotedBinDir}`),
        `${shell} must append with export PATH="$PATH":'<dir>', got:\n${text}`
      );
      assert.equal(text.includes(`export PATH=${quotedBinDir}:"$PATH"`), false, 'must not prepend to PATH');
      assert.equal(process.env.PATH, `/usr/bin:/bin:${binDir}`, 'in-process PATH must also append');

      // Re-running is idempotent and does not append a duplicate line
      const res2 = await addDirToUserPath(binDir, () => {}, { homeDir: shHome, env: { SHELL: shell } });
      assert.equal(res2.ok, true);
      const textAfter = fs.readFileSync(profilePath, 'utf8');
      assert.equal(textAfter, text);
    } finally {
      process.env.PATH = prevPath;
    }
  }
});

test('#917 validateSafeUserPathDirTrust allows user-owned 0775 UPG dirs while refusing world-writable, root g+w, and foreign-group dirs', async (t) => {
  const makeFs = (overrides) => ({
    lstatSync: (p) => {
      if (overrides[p]) return overrides[p];
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
  });
  const dirStat = (uid, gid, mode) => ({
    isSymbolicLink: () => false,
    isDirectory: () => true,
    uid,
    ...(gid === undefined ? {} : { gid }),
    mode,
  });

  const target = '/home/tester/.opencode/bin';
  const item = { key: 'path:opencode', kind: 'path', title: 'OpenCode missing from PATH', addPathDir: target };

  // 1. Default Linux/WSL UPG 0775 user-owned directory & ancestor -> ALLOWED
  const upgFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o775),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o775),
  });
  const upgPlan = await planDoctorFix(item, { platform: 'linux', fsOps: upgFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(upgPlan.ok, true, upgPlan.error || '');
  assert.equal(upgPlan.status, 'planned');

  // 2. Missing gid on stat -> REFUSED (must prove genuine Linux UPG)
  const noGidFs = makeFs({
    '/home': dirStat(0, undefined, 0o755),
    '/home/tester': dirStat(1000, undefined, 0o755),
    '/home/tester/.opencode': dirStat(1000, undefined, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, undefined, 0o775),
  });
  const noGidPlan = await planDoctorFix(item, { platform: 'linux', fsOps: noGidFs, currentUid: 1000 });
  assert.equal(noGidPlan.ok, false);
  assert.match(noGidPlan.error || '', /group\/world-writable/);

  // 2b. macOS shared primary group `staff` (gid 20) 0775 -> REFUSED
  const macStaffFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(501, 20, 0o755),
    '/home/tester/.opencode': dirStat(501, 20, 0o775),
    '/home/tester/.opencode/bin': dirStat(501, 20, 0o775),
  });
  const macStaffPlan = await planDoctorFix(item, { platform: 'darwin', fsOps: macStaffFs, currentUid: 501, currentGid: 20 });
  assert.equal(macStaffPlan.ok, false);
  assert.match(macStaffPlan.error || '', /group\/world-writable/);

  // 2c. Linux shared primary group `users` (gid 100) 0775 -> REFUSED
  const linuxUsersFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 100, 0o755),
    '/home/tester/.opencode': dirStat(1000, 100, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 100, 0o775),
  });
  const linuxUsersPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: linuxUsersFs,
    currentUid: 1000,
    currentGid: 100,
    etcGroupText: 'users:x:100:\n',
    username: 'tester',
  });
  assert.equal(linuxUsersPlan.ok, false);
  assert.match(linuxUsersPlan.error || '', /group\/world-writable/);

  // 2d. Linux /etc/group private group with matching username and no extra members -> ALLOWED; with extra member -> REFUSED
  const etcGroupPrivatePlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: upgFs,
    currentUid: 1000,
    currentGid: 1000,
    etcGroupText: 'tester:x:1000:\n',
    username: 'tester',
  });
  assert.equal(etcGroupPrivatePlan.ok, true, etcGroupPrivatePlan.error || '');

  const etcGroupSharedPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: upgFs,
    currentUid: 1000,
    currentGid: 1000,
    etcGroupText: 'tester:x:1000:otheruser\n',
    username: 'tester',
  });
  assert.equal(etcGroupSharedPlan.ok, false);
  assert.match(etcGroupSharedPlan.error || '', /group\/world-writable/);

  // 3. World-writable 0777 leaf -> REFUSED
  const worldFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o777),
  });
  const worldPlan = await planDoctorFix(item, { platform: 'linux', fsOps: worldFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(worldPlan.ok, false);
  assert.match(worldPlan.error || '', /group\/world-writable/);

  // 4. User-owned 0775 with foreign/shared group -> REFUSED
  const foreignGroupFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(1000, 42, 0o775),
  });
  const foreignGroupPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: foreignGroupFs,
    currentUid: 1000,
    currentGid: 1000,
  });
  assert.equal(foreignGroupPlan.ok, false);
  assert.match(foreignGroupPlan.error || '', /group\/world-writable/);

  // 5. Root-owned 0775 non-sticky directory -> REFUSED
  const rootGwFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(0, 0, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o755),
  });
  const rootGwPlan = await planDoctorFix(item, { platform: 'linux', fsOps: rootGwFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(rootGwPlan.ok, false);
  assert.match(rootGwPlan.error || '', /group\/world-writable/);

  // 6. Another user's 0775 directory -> REFUSED
  const otherUserFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(2000, 2000, 0o775),
  });
  const otherUserPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: otherUserFs,
    currentUid: 1000,
    currentGid: 1000,
  });
  assert.equal(otherUserPlan.ok, false);
  assert.match(otherUserPlan.error || '', /owned by another user/);

  // 7. Real on-disk chmod 0775 lstat mode bits check on POSIX (without touching real os.homedir())
  if (!IS_WIN) {
    const tmp = tempDir(t);
    const realBin = path.join(tmp, 'bin');
    fs.mkdirSync(realBin, { recursive: true });
    fs.chmodSync(tmp, 0o775);
    fs.chmodSync(realBin, 0o775);
    const realSt = fs.lstatSync(realBin);
    assert.equal(realSt.mode & 0o777, 0o775);
    const asLinuxUpg = (st) => ({
      isSymbolicLink: () => st.isSymbolicLink(),
      isDirectory: () => st.isDirectory(),
      uid: 1000,
      gid: 1000,
      mode: st.mode,
    });
    const mappedFs = makeFs({
      '/home': dirStat(0, 0, 0o755),
      '/home/tester': asLinuxUpg(fs.lstatSync(tmp)),
      '/home/tester/.opencode': asLinuxUpg(fs.lstatSync(tmp)),
      '/home/tester/.opencode/bin': asLinuxUpg(realSt),
    });
    const realPlan = await planDoctorFix(item, {
      platform: 'linux',
      fsOps: mappedFs,
      currentUid: 1000,
      currentGid: 1000,
      etcGroupText: 'tester:x:1000:\n',
      username: 'tester',
    });
    assert.equal(realPlan.ok, true, realPlan.error || '');
    assert.equal(realPlan.status, 'planned');
  }
});
