// #557: the empty-catch lint ratchet, and backup mutation paths that must not swallow
// non-ENOENT errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EMPTY_CATCH_AUDITED_FILES,
  EMPTY_CATCH_BASELINE_FILE,
  checkEmptyCatches,
  findUnexplainedEmptyCatches,
  loadEmptyCatchBaseline,
} from '../../scripts/lib/empty-catch.mjs';
import { tokenizeJs } from '../../scripts/lib/js-tokenize.mjs';
import {
  createBackupSnapshot,
  deleteBackupSnapshot,
  getBackupStoreDir,
  pruneBackupStore,
  restoreBackupSnapshot,
} from '../../src/backup.js';
import { isMissingPathError, rethrowUnlessMissing } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const lines = (src) => findUnexplainedEmptyCatches(src).map((h) => h.line);
const errnoError = (code) => Object.assign(new Error(`${code}: injected`), { code });

test('#557 scanner: flags unexplained empty catch blocks', () => {
  assert.deepEqual(lines('try { a(); } catch {}'), [1]);
  assert.deepEqual(lines('try { a(); } catch (err) {}'), [1]);
  assert.deepEqual(lines('try { a(); } catch ({ code }) {\n\n}'), [1]);
  assert.deepEqual(lines('try {\n  a();\n} catch (e) {\n}\n'), [3]);
  // A comment on the next line belongs to the next statement, not to the catch.
  assert.deepEqual(lines('try { a(); } catch {}\n// later\n'), [1]);
  // A regex literal holding `}` and `catch` text must not confuse the scanner.
  assert.deepEqual(lines('const r = /}\\s*catch\\s*{}/;\ntry { a(); } catch {}'), [2]);
  // A regex right after a control-statement condition, holding a quote, must not open a string.
  assert.deepEqual(lines('if (ok) /"/.test(s);\ntry { a(); } catch {}'), [2]);
  assert.deepEqual(lines('while (i--) /\'/.exec(s);\ntry { a(); } catch {}'), [2]);
  // Division after an ordinary call stays division.
  // Same line on purpose: a misread regex would swallow the rest of the line, catch included.
  assert.deepEqual(lines('const n = obj.if(x) / 2; try { f(); } catch {}'), [1]);
  assert.deepEqual(lines('const n = obj?.for(x) / 2; try { f(); } catch {}'), [1]);
  assert.deepEqual(lines('const q = f(x) / 2; const z = "\'";\ntry { a(); } catch {}'), [2]);
});

test('#557 scanner: accepts explained, non-empty, and non-block catches', () => {
  assert.deepEqual(lines('try { a(); } catch {\n  // missing is fine\n}'), []);
  assert.deepEqual(lines('try { a(); } catch { /* best-effort */ }'), []);
  assert.deepEqual(lines('try { a(); } catch {} // best-effort close'), []);
  assert.deepEqual(lines('try { a(); } catch (err) { if (err.code !== "ENOENT") throw err; }'), []);
  assert.deepEqual(lines('p.catch(() => {});'), []);
  assert.deepEqual(lines('const s = "try {} catch {}"; const t = `x ${"} catch {}"} y`;'), []);
  assert.deepEqual(lines('// try {} catch {}\n/* } catch {} */'), []);
  assert.deepEqual(lines('const o = { catch: {} };'), []);
});

test('#557 tokenizer: comments kept on request never change the regex heuristic', () => {
  const src = 'const x = a /* note */ / b; const r = /* c */ /re/g;';
  const plain = tokenizeJs(src);
  const withComments = tokenizeJs(src, { keepComments: true });
  assert.deepEqual(
    withComments.filter((t) => t.type !== 'comment'),
    plain
  );
  assert.equal(withComments.filter((t) => t.type === 'comment').length, 2);
  assert.equal(plain.filter((t) => t.type === 'regex').length, 1);
});

function makeLintRepo(files, baseline) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-557-lint-'));
  const abs = [];
  for (const [rel, src] of Object.entries(files)) {
    const p = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, src);
    abs.push(p);
  }
  if (baseline !== undefined) {
    const p = path.join(root, ...EMPTY_CATCH_BASELINE_FILE.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof baseline === 'string' ? baseline : JSON.stringify({ files: baseline }));
  }
  return { root, abs };
}

test('#557 ratchet: a new empty catch fails; explained ones and non-bin/src files pass', () => {
  const repo = makeLintRepo({
    'src/a.js': 'try { x(); } catch {}\n',
    'bin/b.js': 'try { x(); } catch { /* reason */ }\n',
    'test/c.test.js': 'try { x(); } catch {}\n',
  });
  try {
    const res = checkEmptyCatches({ repoRoot: repo.root, files: repo.abs });
    assert.equal(res.ok, false);
    assert.equal(res.count, 2, 'only bin/ and src/ files are checked');
    assert.equal(res.errors.length, 1);
    assert.match(res.errors[0], /^src\/a\.js: 1 unexplained empty catch block\(s\) at line\(s\) 1; /);
    assert.match(res.errors[0], /isMissingPathError/);
  } finally {
    rmTemp(repo.root);
  }
});

test('#557 ratchet: baseline allows legacy counts, rejects growth, stale counts, and audited files', () => {
  const two = 'try { x(); } catch {}\ntry { y(); } catch {}\n';
  const ok = makeLintRepo({ 'src/legacy.js': two }, { 'src/legacy.js': 2 });
  const grew = makeLintRepo({ 'src/legacy.js': two }, { 'src/legacy.js': 1 });
  const stale = makeLintRepo({ 'src/legacy.js': two }, { 'src/legacy.js': 3, 'src/gone.js': 1 });
  const audited = makeLintRepo({ 'src/backup.js': '' }, { 'src/backup.js': 1, 'src/zero.js': 0 });
  const broken = makeLintRepo({ 'src/a.js': '' }, '{not json');
  try {
    assert.equal(checkEmptyCatches({ repoRoot: ok.root, files: ok.abs }).ok, true);

    const g = checkEmptyCatches({ repoRoot: grew.root, files: grew.abs });
    assert.equal(g.ok, false);
    assert.match(g.errors[0], /baseline allows 1; a new one was added\) at line\(s\) 1, 2/);

    const s = checkEmptyCatches({ repoRoot: stale.root, files: stale.abs });
    assert.equal(s.ok, false);
    assert.ok(s.errors.some((e) => /"src\/legacy\.js" allows 3 but 2 remain; lower the entry to 2/.test(e)));
    assert.ok(s.errors.some((e) => /"src\/gone\.js" is not a checked bin\/ or src\/ file/.test(e)));

    const a = loadEmptyCatchBaseline(audited.root);
    assert.ok(a.errors.some((e) => /"src\/backup\.js" is an audited mutation module/.test(e)));
    assert.ok(a.errors.some((e) => /"src\/zero\.js" must be a positive integer/.test(e)));
    assert.equal(a.files.size, 0);

    const b = checkEmptyCatches({ repoRoot: broken.root, files: broken.abs });
    assert.equal(b.ok, false);
    assert.match(b.errors[0], /empty-catch-baseline\.json: unreadable/);
  } finally {
    for (const r of [ok, grew, stale, audited, broken]) rmTemp(r.root);
  }
});

test('#557 repo: audited mutation modules have no unexplained empty catch and the baseline is current', () => {
  for (const rel of EMPTY_CATCH_AUDITED_FILES) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.deepEqual(findUnexplainedEmptyCatches(src), [], rel);
  }
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.m?js$/.test(ent.name)) files.push(p);
    }
  };
  walk(path.join(REPO_ROOT, 'bin'));
  walk(path.join(REPO_ROOT, 'src'));
  const res = checkEmptyCatches({ repoRoot: REPO_ROOT, files });
  assert.deepEqual(res.errors, []);
});

test('#557 fs-safe: only ENOENT and ENOTDIR count as a missing path', () => {
  for (const code of ['ENOENT', 'ENOTDIR']) {
    assert.equal(isMissingPathError(errnoError(code)), true);
    assert.doesNotThrow(() => rethrowUnlessMissing(errnoError(code)));
  }
  for (const code of ['EACCES', 'EPERM', 'EIO', 'ELOOP', undefined]) {
    assert.equal(isMissingPathError(errnoError(code)), false);
    assert.throws(() => rethrowUnlessMissing(errnoError(code)), { code });
  }
  assert.equal(isMissingPathError(null), false);
});

function createSandbox() {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-557-backup-'));
  const root = fs.realpathSync.native(raw);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config', 'harness-mgr');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  for (const d of [homeDir, configDir, appData, localAppData]) fs.mkdirSync(d, { recursive: true });
  return { root, configDir, opts: { homeDir, configDir, appData, localAppData } };
}

function snapshotTwice(sb) {
  const target = path.join(sb.configDir, 'config.json');
  const ids = [];
  for (let i = 0; i < 2; i++) {
    fs.writeFileSync(target, JSON.stringify({ idx: i }));
    const r = createBackupSnapshot({
      ...sb.opts,
      trigger: 'auto:config-reset',
      targets: [target],
      skipPrune: true,
      nowMs: 1_700_000_000_000 + i * 1000,
    });
    assert.equal(r.ok, true, r.error);
    ids.push(r.snapshot.id);
  }
  return { target, ids, blobsDir: path.join(getBackupStoreDir(sb.opts), 'blobs') };
}

/** Make `fs.unlinkSync` fail with `code` for blob files only; the store's own manifests still unlink. */
function failBlobUnlinks(t, blobsDir, code) {
  const realUnlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (p, ...rest) => {
    if (path.dirname(String(p)) === blobsDir && String(p).endsWith('.gz')) throw errnoError(code);
    return realUnlink.call(fs, p, ...rest);
  });
}

const blobCount = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.gz')).length;

test('#557 backup prune: EACCES on blob GC is reported, not swallowed', (t) => {
  const sb = createSandbox();
  try {
    const { blobsDir } = snapshotTwice(sb);
    failBlobUnlinks(t, blobsDir, 'EACCES');
    const res = pruneBackupStore({ ...sb.opts, maxSnapshots: 1 });
    assert.equal(res.ok, true, 'snapshot pruning itself succeeded');
    assert.equal(res.prunedSnapshots.length, 1);
    assert.equal(res.removedBlobs, 0);
    assert.equal(res.gcErrors.length, 1);
    assert.equal(res.gcErrors[0].code, 'EACCES');
    assert.equal(path.dirname(res.gcErrors[0].path), blobsDir);
    assert.match(res.warning, /Could not read or delete 1 backup store file\(s\) during cleanup \(first: EACCES /);
    assert.equal(blobCount(blobsDir), 2, 'the blob that could not be deleted is still there');
  } finally {
    rmTemp(sb.root);
  }
});

test('#557 backup prune: a blob that vanished (ENOENT) stays benign', (t) => {
  const sb = createSandbox();
  try {
    const { blobsDir } = snapshotTwice(sb);
    failBlobUnlinks(t, blobsDir, 'ENOENT');
    const res = pruneBackupStore({ ...sb.opts, maxSnapshots: 1 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.gcErrors, []);
    assert.equal(res.warning, undefined);
  } finally {
    rmTemp(sb.root);
  }
});

test('#557 backup delete: EIO on blob GC is reported with a warning', (t) => {
  const sb = createSandbox();
  try {
    const { ids, blobsDir } = snapshotTwice(sb);
    failBlobUnlinks(t, blobsDir, 'EIO');
    const res = deleteBackupSnapshot(ids[0], sb.opts);
    assert.equal(res.ok, true);
    assert.equal(res.removedBlobs, 0);
    assert.equal(res.gcErrors.length, 1);
    assert.equal(res.gcErrors[0].code, 'EIO');
    assert.match(res.warning, /first: EIO /);
  } finally {
    rmTemp(sb.root);
  }
});

// Inject faults in the real restore worker. The parent also fsyncs the backup store.
function failRestoreFsync(t, root, code, failCleanup) {
  const marker = path.join(root, 'fsync-called');
  const preload = path.join(root, 'restore-fault.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    fs.fsyncSync = () => {
      fs.writeFileSync(${JSON.stringify(marker)}, 'called');
      throw Object.assign(new Error('restore fsync failed'), { code: ${JSON.stringify(code)} });
    };
    if (${failCleanup}) {
      fs.unlinkSync = () => { throw Object.assign(new Error('unlink failed'), { code: 'EACCES' }); };
    }
  `);
  const spawn = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (cmd, args, opts) => {
    if (cmd === process.execPath && path.basename(args[0]) === 'backup-restore-io.js') {
      return spawn(cmd, ['--require', preload, ...args], opts);
    }
    return spawn(cmd, args, opts);
  });
  return marker;
}

for (const [code, succeeds, failCleanup] of [
  ['EIO', false, false], ['ENOTSUP', true, false], ['EOPNOTSUPP', true, false],
  ['EBADF', false, false], ['EPERM', process.platform === 'win32', false], ['EIO', false, true],
]) {
  test(`#557 backup restore: fsync ${code} on a new file (cleanup failure: ${failCleanup})`, (t) => {
    const sb = createSandbox();
    try {
      const { target, ids } = snapshotTwice(sb);
      fs.unlinkSync(target);
      const before = fs.readdirSync(sb.configDir);
      const marker = failRestoreFsync(t, sb.root, code, failCleanup);
      const res = restoreBackupSnapshot(ids[1], sb.opts);
      assert.equal(fs.existsSync(marker), true, 'the worker reached fsync');
      assert.equal(res.ok, succeeds, res.error);
      if (succeeds) {
        assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ idx: 1 }));
      } else {
        assert.equal(res.code, code);
        assert.match(res.error, /restore fsync failed/);
        assert.equal(fs.existsSync(target), false);
        if (failCleanup) {
          const leftover = fs.readdirSync(sb.configDir).filter(name => !before.includes(name));
          assert.equal(leftover.length, 1);
          assert.ok(res.error.includes(path.join(sb.configDir, leftover[0])));
          assert.match(res.error, /EACCES/);
        } else {
          assert.deepEqual(fs.readdirSync(sb.configDir), before);
        }
      }
    } finally {
      rmTemp(sb.root);
    }
  });
}

test('#557 backup prune: EACCES removing a stale temp file is reported with its exact path', (t) => {
  const sb = createSandbox();
  try {
    snapshotTwice(sb);
    const storeDir = getBackupStoreDir(sb.opts);
    const stale = path.join(storeDir, `.hm-tmp.${process.pid}.1700000000000.0123456789ab.tmp`);
    fs.writeFileSync(stale, 'partial');
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    const realUnlink = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (p, ...rest) => {
      if (String(p) === stale) throw errnoError('EACCES');
      return realUnlink.call(fs, p, ...rest);
    });
    const res = pruneBackupStore({ ...sb.opts, maxSnapshots: 5 });
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.gcErrors.map((e) => [e.path, e.code]),
      [[stale, 'EACCES']]
    );
    assert.match(res.warning, /first: EACCES /);
    assert.equal(fs.existsSync(stale), true);
  } finally {
    rmTemp(sb.root);
  }
});
