import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import { computeCleanedUserPath, planDoctorFixes } from '../../src/doctor-fixers.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1194-'));
  t.after(() => rmTemp(dir));
  return dir;
}

function makeWinStatFn(existingDirs) {
  const normalizedExisting = new Set(
    existingDirs.map((d) => path.win32.normalize(d).replace(/\\+$/, '').toLowerCase())
  );
  return (target) => {
    const norm = path.win32.normalize(target).replace(/\\+$/, '').toLowerCase();
    if (normalizedExisting.has(norm) || /^[a-z]:\\$/i.test(`${norm}\\`)) {
      if (normalizedExisting.has(norm) || /^[a-z]:$/i.test(norm) || /^[a-z]:\\$/i.test(norm)) {
        return { isDirectory: () => true };
      }
    }
    throw Object.assign(new Error(`ENOENT: ${target}`), { code: 'ENOENT' });
  };
}

test('#1194 partitions Windows mixed saved-Registry + stale process-only dead PATH entries', async (t) => {
  const home = tempDir(t);
  const validDir = home;
  const savedDeadDir = 'C:\\Users\\testuser\\go\\bin';
  const staleProcessDeadDir = 'C:\\NonExistent1194\\nodejs\\';
  let userRegPath = `%USERPROFILE%\\go\\bin;${validDir}`;
  const env = { USERPROFILE: 'C:\\Users\\testuser' };

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${staleProcessDeadDir};${savedDeadDir};${validDir}`,
    env,
    readUserPath: () => ({ value: userRegPath, kind: 'ExpandString', machine: '' }),
  });

  const actionable = diag.items.find((it) => it.key === 'path-hygiene:dead');
  const pending = diag.items.find((it) => it.key === 'path-hygiene:dead:pending-restart');
  assert.ok(actionable, 'expected actionable path-hygiene:dead item');
  assert.ok(pending, 'expected informational path-hygiene:dead:pending-restart item');

  assert.equal(actionable.kind, 'path-hygiene');
  assert.equal(actionable.severity, 'warn');
  assert.equal(actionable.fixTier, 'safe-auto');
  assert.equal(actionable.hygieneKind, 'dead');
  assert.equal(actionable.title, 'PATH has 1 dead directory');
  assert.equal(actionable.subtitle, '1 dead');
  assert.deepEqual(actionable.dirs, [savedDeadDir]);
  assert.equal(actionable.path, savedDeadDir);
  assert.match(actionable.detail, /1 PATH entry does not exist on disk \(e\.g\. C:\\Users\\testuser\\go\\bin\)\./);
  assert.equal(actionable.detail.includes(staleProcessDeadDir), false);

  assert.equal(pending.kind, 'path-pending-restart');
  assert.equal(pending.severity, 'info');
  assert.equal(pending.fixTier, 'manual-guided');
  assert.deepEqual(pending.actions, []);
  assert.equal(pending.hygieneKind, 'dead');
  assert.deepEqual(pending.dirs, [staleProcessDeadDir]);
  assert.equal(pending.path, staleProcessDeadDir);
  assert.equal(pending.title, 'PATH has 1 dead directory (pending shell restart)');
  assert.equal(pending.subtitle, 'pending shell restart');
  assert.ok(pending.detail.includes(staleProcessDeadDir));
  assert.match(pending.detail, /Saved PATH is already clean for this entry; open a new terminal/);

  // Plan fix against mock registry + statFn: must prune exactly 1 dead User PATH entry (matching actionable finding).
  const statFn = makeWinStatFn([validDir]);
  const winUserPathAdapter = {
    readUserPath: async () => ({ value: userRegPath, kind: 'ExpandString', machine: '' }),
    writeUserPath: async (nextVal) => {
      userRegPath = nextVal;
      return { ok: true };
    },
  };
  const planBundle = await planDoctorFixes(diag, {
    platform: 'win32',
    env,
    statFn,
    winUserPathAdapter,
  });
  const hygienePlans = planBundle.planned.filter((p) => p.kind === 'path-hygiene');
  assert.equal(hygienePlans.length, 1);
  assert.deepEqual(hygienePlans[0].removedDead, ['%USERPROFILE%\\go\\bin']);
  assert.deepEqual(hygienePlans[0].removedDuplicates, []);
  assert.match(hygienePlans[0].summary, /Prune 1 dead and 0 duplicate User PATH entries/);
  const skippedPending = planBundle.skipped.find((s) => s.key === 'path-hygiene:dead:pending-restart');
  assert.ok(skippedPending);
  assert.equal(skippedPending.kind, 'path-pending-restart');

  // After saved User PATH is cleaned, re-running diagnostics collapses to single path-pending-restart on original key.
  userRegPath = validDir;
  const postDiag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${staleProcessDeadDir};${savedDeadDir};${validDir}`,
    env,
    readUserPath: () => ({ value: userRegPath, kind: 'ExpandString', machine: '' }),
  });
  assert.equal(postDiag.items.some((it) => it.kind === 'path-hygiene' && it.hygieneKind === 'dead'), false);
  const postPending = postDiag.items.filter((it) => it.kind === 'path-pending-restart' && it.hygieneKind === 'dead');
  assert.equal(postPending.length, 1);
  assert.equal(postPending[0].key, 'path-hygiene:dead');
  assert.deepEqual(postPending[0].dirs, [staleProcessDeadDir, savedDeadDir]);
});

test('#1194 handles plural Windows mixed dead dirs across User + Machine PATH with case/slash normalization', (t) => {
  const home = tempDir(t);
  const stale1 = 'C:\\Stale\\One';
  const stale2 = 'C:\\Stale\\Two';
  const savedUser = 'C:\\Users\\testuser\\dead-a';
  const savedMachine = 'C:\\Program Files\\dead-b\\';

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${stale1};${savedUser};${stale2};${savedMachine}`,
    env: {},
    readUserPath: () => ({
      value: 'C:/Users/TestUser/dead-a/',
      kind: 'String',
      machine: 'c:\\program files\\DEAD-B',
    }),
  });

  const actionable = diag.items.find((it) => it.key === 'path-hygiene:dead');
  const pending = diag.items.find((it) => it.key === 'path-hygiene:dead:pending-restart');
  assert.ok(actionable);
  assert.ok(pending);
  assert.equal(actionable.title, 'PATH has 2 dead directories');
  assert.equal(actionable.subtitle, '2 dead');
  assert.deepEqual(actionable.dirs, [savedUser, savedMachine]);
  assert.equal(actionable.path, savedUser);
  assert.match(actionable.detail, /2 PATH entries do not exist on disk \(e\.g\. C:\\Users\\testuser\\dead-a\)\./);

  assert.equal(pending.title, 'PATH has 2 dead directories (pending shell restart)');
  assert.deepEqual(pending.dirs, [stale1, stale2]);
  assert.equal(pending.path, stale1);
  assert.match(pending.detail, /Saved PATH is already clean for these entries;/);
});

test('#1194 partitions Windows mixed duplicate PATH entries including partial duplicate counts', async (t) => {
  const home = tempDir(t);
  const dirA = 'C:\\Tools\\A';
  const dirB = 'C:\\Tools\\B';
  const dirC = 'C:\\Tools\\C';

  // Case 1: Distinct dirs: dirA duplicated in saved PATH, dirB duplicated only in process PATH (once in saved), dirC absent from saved.
  const diagDistinct = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${dirB};${dirA};${dirB};${dirA};${dirC};${dirC}`,
    env: {},
    readUserPath: () => ({ value: `${dirA};${dirA};${dirB}`, kind: 'ExpandString', machine: '' }),
  });

  const actDistinct = diagDistinct.items.find((it) => it.key === 'path-hygiene:duplicates');
  const pendDistinct = diagDistinct.items.find((it) => it.key === 'path-hygiene:duplicates:pending-restart');
  assert.ok(actDistinct);
  assert.ok(pendDistinct);
  assert.equal(actDistinct.title, 'PATH has 1 duplicate entry');
  assert.equal(actDistinct.subtitle, '1 dupes');
  assert.deepEqual(actDistinct.dirs, [dirA]);
  assert.equal(actDistinct.path, dirA);
  assert.match(actDistinct.detail, /1 duplicate directory appears multiple times in PATH \(e\.g\. C:\\Tools\\A\)\./);

  assert.equal(pendDistinct.kind, 'path-pending-restart');
  assert.equal(pendDistinct.hygieneKind, 'duplicates');
  assert.equal(pendDistinct.title, 'PATH has 2 duplicate entries (pending shell restart)');
  assert.deepEqual(pendDistinct.dirs, [dirB, dirC]);
  assert.equal(pendDistinct.path, dirB);
  assert.deepEqual(pendDistinct.actions, []);

  // Case 2: Partial duplicate count on the same dir: 3 copies in live PATH -> dirs:[dirA, dirA], 2 copies in saved PATH -> 1 saved dupe + 1 process-only dupe.
  const savedPartial = `${dirA};${dirA}`;
  const diagPartial = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${dirA};${dirA};${dirA}`,
    env: {},
    readUserPath: () => ({ value: savedPartial, kind: 'ExpandString', machine: '' }),
  });
  const actPartial = diagPartial.items.find((it) => it.key === 'path-hygiene:duplicates');
  const pendPartial = diagPartial.items.find((it) => it.key === 'path-hygiene:duplicates:pending-restart');
  assert.ok(actPartial);
  assert.ok(pendPartial);
  assert.deepEqual(actPartial.dirs, [dirA]);
  assert.deepEqual(pendPartial.dirs, [dirA]);
  assert.match(pendPartial.detail, /Excess process-only duplicate; open a new terminal/);
  assert.equal(pendPartial.detail.includes('Saved PATH is already clean'), false);

  const cleaned = computeCleanedUserPath(savedPartial, {
    platform: 'win32',
    env: {},
    statFn: makeWinStatFn([dirA]),
  });
  assert.equal(cleaned.removedDuplicates.length, actPartial.dirs.length);
});

test('#1194 preserves boundary cases (all in saved, all process-only, unavailable registry)', (t) => {
  const home = tempDir(t);
  const dead1 = 'C:\\Missing\\One';
  const dead2 = 'C:\\Missing\\Two';

  // All entries still in saved PATH -> untouched single path-hygiene item, no pending-restart item.
  const allSaved = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${dead1};${dead2}`,
    env: {},
    readUserPath: () => ({ value: `${dead1};${dead2}`, kind: 'String', machine: '' }),
  });
  const savedDead = allSaved.items.filter((it) => it.hygieneKind === 'dead');
  assert.equal(savedDead.length, 1);
  assert.equal(savedDead[0].kind, 'path-hygiene');
  assert.equal(savedDead[0].key, 'path-hygiene:dead');
  assert.deepEqual(savedDead[0].dirs, [dead1, dead2]);

  // All entries process-only -> keeps original key 'path-hygiene:dead' (no ':pending-restart' suffix).
  const allStale = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${dead1};${dead2}`,
    env: {},
    readUserPath: () => ({ value: 'C:\\Windows\\System32', kind: 'String', machine: '' }),
  });
  const staleDead = allStale.items.filter((it) => it.hygieneKind === 'dead');
  assert.equal(staleDead.length, 1);
  assert.equal(staleDead[0].kind, 'path-pending-restart');
  assert.equal(staleDead[0].key, 'path-hygiene:dead');

  // Unavailable registry -> untouched path-hygiene item.
  const unavail = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${dead1};${dead2}`,
    env: {},
    readUserPath: () => {
      throw new Error('Registry unavailable');
    },
  });
  const unavailDead = unavail.items.filter((it) => it.hygieneKind === 'dead');
  assert.equal(unavailDead.length, 1);
  assert.equal(unavailDead[0].kind, 'path-hygiene');
  assert.equal(unavailDead[0].key, 'path-hygiene:dead');
});

for (const plat of ['linux', 'darwin']) {
  test(`#1194 partitions POSIX (${plat}) dead & duplicate PATH entries only when managed literal profile is complete`, (t) => {
    const home = tempDir(t);
    const savedDead = '/opt/hm-test-still-dead';
    const staleDead = '/opt/hm-test-stale-dead';
    const savedDup = '/opt/hm-test-valid-saved-dup';
    const staleDup = '/opt/hm-test-valid-stale-dup';
    const origStatSync = fs.statSync.bind(fs);
    t.mock.method(fs, 'statSync', (target, opts) => {
      if (target === savedDup || target === staleDup) {
        return { isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false, mode: 0o40755 };
      }
      if (target === savedDead || target === staleDead) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return origStatSync(target, opts);
    });
    const profile = path.join(home, '.profile');
    fs.writeFileSync(
      profile,
      `# Added by harness-mgr (hm)\nexport PATH="${savedDead}:${savedDup}:${savedDup}"\n`
    );

    const diag = runDoctorDiagnostics({
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: plat,
      isWsl: false,
      env: { SHELL: '/bin/sh' },
      pathEnv: `${staleDead}:${savedDead}:${staleDup}:${savedDup}:${staleDup}:${savedDup}`,
    });

    const actDead = diag.items.find((it) => it.key === 'path-hygiene:dead');
    const pendDead = diag.items.find((it) => it.key === 'path-hygiene:dead:pending-restart');
    assert.ok(actDead);
    assert.ok(pendDead);
    assert.equal(actDead.fixTier, 'manual-guided');
    assert.deepEqual(actDead.dirs, [savedDead]);
    assert.equal(pendDead.kind, 'path-pending-restart');
    assert.deepEqual(pendDead.dirs, [staleDead]);

    const actDup = diag.items.find((it) => it.key === 'path-hygiene:duplicates');
    const pendDup = diag.items.find((it) => it.key === 'path-hygiene:duplicates:pending-restart');
    assert.ok(actDup);
    assert.ok(pendDup);
    assert.equal(actDup.fixTier, 'manual-guided');
    assert.deepEqual(actDup.dirs, [savedDup]);
    assert.equal(pendDup.kind, 'path-pending-restart');
    assert.deepEqual(pendDup.dirs, [staleDup]);

    // Partial profile referencing $PATH (complete: false) must NOT partition or downgrade.
    fs.writeFileSync(profile, `# Added by harness-mgr (hm)\nexport PATH="${savedDead}:$PATH"\n`);
    const partialDiag = runDoctorDiagnostics({
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: plat,
      isWsl: false,
      env: { SHELL: '/bin/sh' },
      pathEnv: `${staleDead}:${savedDead}:${staleDup}:${staleDup}`,
    });
    const partialDead = partialDiag.items.find((it) => it.key === 'path-hygiene:dead');
    assert.ok(partialDead);
    assert.equal(partialDead.kind, 'path-hygiene');
    assert.deepEqual(partialDead.dirs, [staleDead, savedDead]);
    assert.equal(partialDiag.items.some((it) => it.key === 'path-hygiene:dead:pending-restart'), false);
  });
}

test('#1194 mergeDoctorDiagnostics and TUI inspector preserve both actionable and pending-restart items', (t) => {
  const home = tempDir(t);
  const savedDead = 'C:\\Users\\testuser\\go\\bin';
  const staleDead = 'C:\\NonExistent1194\\nodejs\\';

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: `${staleDead};${savedDead}`,
    env: {},
    readUserPath: () => ({ value: savedDead, kind: 'String', machine: '' }),
  });

  const merged = mergeDoctorDiagnostics(computeInMemoryDoctorDiagnostics({}), diag);
  const act = merged.items.find((it) => it.key === 'path-hygiene:dead');
  const pend = merged.items.find((it) => it.key === 'path-hygiene:dead:pending-restart');
  assert.ok(act, 'mergeDoctorDiagnostics must keep path-hygiene:dead');
  assert.ok(pend, 'mergeDoctorDiagnostics must keep path-hygiene:dead:pending-restart');

  const state = { doctorDiagnostics: merged };
  const actPanel = buildDoctorInspectorPanel(state, act, 72, 24).join('\n');
  const pendPanel = buildDoctorInspectorPanel(state, pend, 72, 24).join('\n');
  assert.match(actPanel, /PATH Hygiene/);
  assert.ok(actPanel.includes(savedDead));
  assert.equal(actPanel.includes(staleDead), false);
  assert.match(pendPanel, /pending shell restart/);
  assert.ok(pendPanel.includes(staleDead));
});
