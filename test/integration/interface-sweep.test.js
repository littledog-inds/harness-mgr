import test from 'node:test';
import assert from 'node:assert/strict';
import { sweep } from '../../scripts/qa-interface-sweep.mjs';

test('real PTY opens Help, dismisses with Escape and restores the console', { timeout: 90000 }, async () => {
  const rows = await sweep({ only: 'help', mode: '110x32-color' });
  for (const id of ['open', 'key-j', 'key-pagedown', 'key-end', 'Escape', 'restore']) {
    const unit = rows.find(row => row.element === id);
    assert.equal(unit?.status, 'covered', JSON.stringify(unit));
  }
});

test('narrow plain PTY checks Settings reset buttons and the saved config', { timeout: 180000 }, async () => {
  const rows = await sweep({ only: 'settings', mode: '60x18-plain' });
  for (const name of ['open', 'settingsConfirmBtns-0-no', 'settingsConfirmBtns-0-yes', 'restore']) {
    const unit = rows.find(r => r.element === name);
    if (name === 'settingsConfirmBtns-0-yes' && unit?.assertion === 'progress') {
      // A slow reset can expose missing progress. The sweep must flag it even
      // when the file mutation succeeded, independently of replay timing.
      assert.equal(unit.outcome, true);
      assert.ok(unit.busyMs > 300 && unit.busyMs <= unit.elapsed);
      assert.ok(['confirmed', 'needs_validation'].includes(unit.status));
    } else {
      assert.equal(unit?.status, 'covered', name + ' ' + JSON.stringify(unit));
    }
  }
});

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { writeReport } from '../../scripts/qa-interface-sweep.mjs';
import { evidence } from '../../scripts/lib/interface-filing.mjs';

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-interface-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('incomplete reports preserve frames but cannot authorize issue filing', t => {
  const row = { surface: 'help', element: 'open', mode: '110x32-color', assertion: 'layout',
    status: 'confirmed', frame: 'Help' };
  const dir = writeReport([row], true, scratch(t));
  const read = name => {
    const file = path.join(dir, name);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  assert.equal(read('screens.json')['help/110x32-color/open'], 'Help');
  const [saved] = read('coverage-ledger.json');
  assert.equal(saved.status, 'needs_validation');
  assert.equal(evidence(saved, 'ubuntu-latest', 'a'.repeat(40)), null);
});

test('aborting the local loop removes its detached checkout', { skip: process.platform === 'win32' }, t => {
  const cwd = scratch(t);
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' };
  const run = (cmd, args) => execFileSync(cmd, args, { cwd, env, shell: false, encoding: 'utf8', timeout: 30000 });
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.mkdirSync(path.join(cwd, 'scripts'));
  fs.writeFileSync(path.join(cwd, 'scripts', 'qa-interface-sweep.mjs'), 'setInterval(() => {}, 1000);');
  run('git', ['init', '-q']);
  run('git', ['add', 'scripts']);
  run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture']);
  const sha = run('git', ['rev-parse', 'HEAD']).trim();
  const before = run('git', ['worktree', 'list', '--porcelain']);
  const loop = new URL('../../scripts/qa-interface-loop.mjs', import.meta.url);
  run(process.execPath, ['--input-type=module', '-e', `
    import { runRevision } from ${JSON.stringify(loop.href)};
    const controller = new AbortController();
    const done = runRevision(process.argv[1], controller.signal);
    controller.abort();
    await done;
  `, sha]);
  assert.equal(run('git', ['worktree', 'list', '--porcelain']), before);
  const [dir] = fs.readdirSync(path.join(cwd, 'src'));
  assert.deepEqual(fs.readdirSync(path.join(cwd, 'src', dir)), []);
});
