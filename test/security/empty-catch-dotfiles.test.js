// #557: dotfiles mutation paths must not swallow real I/O errors (EACCES, EIO); ENOENT stays benign.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { linkDotfiles, unlinkDotfiles, loadDotfilesState } from '../../src/dotfiles.js';

const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const POSIX_PERMS_SKIP = IS_WIN ? 'POSIX permissions do not apply on Windows' : IS_ROOT ? 'root ignores permissions' : false;

function sandbox(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-557-dotfiles-'));
  const root = fs.realpathSync.native(raw);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const opts = {
    homeDir,
    configDir: path.join(root, 'config', 'harness-mgr'),
    backupDir: path.join(root, 'backups'),
    xdgConfigHome: path.join(homeDir, '.config'),
    appData: path.join(root, 'appdata'),
    localAppData: path.join(root, 'localappdata'),
  };
  for (const d of [homeDir, opts.configDir, opts.backupDir, opts.xdgConfigHome, opts.appData, opts.localAppData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const sourceDir = path.join(root, 'dotfiles-repo');
  return { root, homeDir, sourceDir, opts };
}

function writeFile(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

const errno = (code, p) => Object.assign(new Error(`${code}: simulated, '${p}'`), { code });

test('#557 lock: a config directory that cannot be created is reported, not hidden', async (t) => {
  await t.test('parent is a regular file (all platforms)', (t) => {
    const sb = sandbox(t);
    writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# rules\n');
    const blocker = path.join(sb.root, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    const configDir = path.join(blocker, 'harness-mgr');
    const res = linkDotfiles(sb.sourceDir, { ...sb.opts, configDir });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ELOCKED');
    assert.match(res.error, /Failed to create the dotfiles config directory/);
    assert.equal(fs.existsSync(path.join(sb.homeDir, '.claude', 'CLAUDE.md')), false);
  });

  await t.test('EACCES on the parent names the code', { skip: POSIX_PERMS_SKIP }, (t) => {
    const sb = sandbox(t);
    const locked = path.join(sb.root, 'locked');
    fs.mkdirSync(locked, { mode: 0o500 });
    fs.chmodSync(locked, 0o500);
    let res;
    try {
      res = unlinkDotfiles({ ...sb.opts, configDir: path.join(locked, 'harness-mgr') });
    } finally {
      fs.chmodSync(locked, 0o700);
    }
    assert.equal(res.code, 'ELOCKED');
    assert.match(res.error, /Failed to create the dotfiles config directory .*EACCES/);
  });
});

test('#557 link: an original that cannot be removed after replacement is reported as a warning', async (t) => {
  const failOrigUnlink = (code) => ({
    ...fs,
    unlinkSync: (p) => {
      if (path.basename(String(p)).includes('.hm-orig-')) throw errno(code, p);
      return fs.unlinkSync(p);
    },
  });

  for (const code of ['EACCES', 'EIO']) {
    await t.test(`${code} keeps the original and says where`, (t) => {
      const sb = sandbox(t);
      writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# repo rules\n');
      const target = path.join(sb.homeDir, '.claude', 'CLAUDE.md');
      writeFile(target, '# host original\n');
      const res = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failOrigUnlink(code) });
      assert.equal(res.ok, true, JSON.stringify(res.errors));
      assert.equal(res.linked.length, 1);
      const warning = res.linked[0].warning;
      assert.match(warning, new RegExp(`kept at .*\\.hm-orig-.*\\(${code}\\)`));
      const kept = warning.match(/kept at (.*) \(/)[1];
      assert.equal(fs.readFileSync(kept, 'utf8'), '# host original\n');
      assert.equal(fs.readFileSync(target, 'utf8'), '# repo rules\n');
    });
  }

  await t.test('ENOENT (already gone) stays benign', (t) => {
    const sb = sandbox(t);
    writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# repo rules\n');
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# host original\n');
    const res = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failOrigUnlink('ENOENT') });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal('warning' in res.linked[0], false);
  });

  await t.test('a clean replacement carries no warning', (t) => {
    const sb = sandbox(t);
    writeFile(path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md'), '# repo rules\n');
    writeFile(path.join(sb.homeDir, '.claude', 'CLAUDE.md'), '# host original\n');
    const res = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal('warning' in res.linked[0], false);
    const leftovers = fs.readdirSync(path.join(sb.homeDir, '.claude')).filter((n) => n.includes('.hm-orig-'));
    assert.deepEqual(leftovers, []);
  });
});

test('#557 link: a partial directory copy that cannot be removed is named in the error', async (t) => {
  const setup = (t) => {
    const sb = sandbox(t);
    writeFile(path.join(sb.sourceDir, 'skills', 'claude', 'demo', 'SKILL.md'), '# Demo skill\n');
    writeFile(path.join(sb.sourceDir, 'skills', 'claude', 'demo', 'lib', 'helper.md'), '# helper\n');
    return sb;
  };
  // The copy fails on its first file write; the cleanup `rmSync` then fails with `rmCode`.
  const failingCopyFs = (rmCode) => {
    let copyRoot = null;
    return {
      ...fs,
      mkdirSync: (p, o) => {
        if (copyRoot === null && path.basename(String(p)) === 'demo') copyRoot = String(p);
        return fs.mkdirSync(p, o);
      },
      openSync: (p, ...rest) => {
        if (copyRoot && String(p).startsWith(copyRoot + path.sep)) throw errno('EIO', p);
        return fs.openSync(p, ...rest);
      },
      writeFileSync: (p, ...rest) => {
        if (copyRoot && typeof p === 'string' && p.startsWith(copyRoot + path.sep)) throw errno('EIO', p);
        return fs.writeFileSync(p, ...rest);
      },
      rmSync: (p, o) => {
        if (rmCode && String(p) === copyRoot) throw errno(rmCode, p);
        return fs.rmSync(p, o);
      },
    };
  };

  await t.test('EACCES on cleanup is surfaced', (t) => {
    const sb = setup(t);
    const res = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failingCopyFs('EACCES') });
    assert.equal(res.ok, false);
    assert.equal(res.errors.length, 1, JSON.stringify(res));
    assert.match(res.errors[0].error, /EIO/);
    assert.match(res.errors[0].error, /partial copy left at .*demo \(EACCES\)/);
  });

  await t.test('a successful cleanup adds nothing and leaves no copy', (t) => {
    const sb = setup(t);
    const res = linkDotfiles(sb.sourceDir, { ...sb.opts, preferCopy: true, fsOps: failingCopyFs(null) });
    assert.equal(res.ok, false);
    assert.doesNotMatch(res.errors[0].error, /partial copy left/);
    assert.equal(fs.existsSync(res.errors[0].targetPath), false);
  });
});

test('#557 unlink: a dangling link whose text cannot be read is kept as uninspectable', { skip: IS_WIN && 'needs POSIX symlinks' }, async (t) => {
  const setup = (t) => {
    const sb = sandbox(t);
    const src = path.join(sb.sourceDir, 'rules', 'claude', 'CLAUDE.md');
    writeFile(src, '# repo rules\n');
    const linked = linkDotfiles(sb.sourceDir, sb.opts);
    assert.equal(linked.ok, true, JSON.stringify(linked.errors));
    assert.equal(linked.linked[0].method, 'symlink');
    const target = linked.linked[0].targetPath;
    fs.rmSync(src); // the managed link now dangles
    return { sb, target };
  };
  const readlinkFails = (code, target) => ({
    ...fs,
    readlinkSync: (p, ...rest) => {
      if (String(p) === target) throw errno(code, p);
      return fs.readlinkSync(p, ...rest);
    },
  });

  for (const code of ['EACCES', 'EIO']) {
    await t.test(`${code} keeps the link and its ownership record`, (t) => {
      const { sb, target } = setup(t);
      const res = unlinkDotfiles({ ...sb.opts, fsOps: readlinkFails(code, target) });
      assert.deepEqual(res.unlinked, []);
      assert.equal(res.skipped.find((s) => s.targetPath === target)?.reason, 'uninspectable');
      assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
      assert.ok(loadDotfilesState(sb.opts).entries['rules/claude/CLAUDE.md']);
      // A later run that can read the link removes it.
      const retry = unlinkDotfiles(sb.opts);
      assert.deepEqual(retry.unlinked.map((u) => u.repoKey), ['rules/claude/CLAUDE.md']);
      assert.equal(fs.existsSync(target), false);
    });
  }

  await t.test('ENOENT (link vanished) stays benign: unproven ownership, nothing removed', (t) => {
    const { sb, target } = setup(t);
    const res = unlinkDotfiles({ ...sb.opts, fsOps: readlinkFails('ENOENT', target) });
    assert.deepEqual(res.unlinked, []);
    assert.equal(res.skipped.find((s) => s.targetPath === target)?.reason, 'unmanaged-symlink');
  });
});
