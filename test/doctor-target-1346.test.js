import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cmdDoctor } from '../src/cli/doctor.js';
import { CliError, createCliContext, parseCliArgs } from '../src/cli/shared.js';
import { validateCliJsonPayload } from '../src/json-contracts.js';
import { rmTemp } from './helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../bin/hm.js', import.meta.url));

function doctor(t, ...args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-doctor-1346-'));
  t.after(() => rmTemp(home));
  const result = spawnSync(process.execPath, [bin, 'doctor', ...args], {
    cwd: home, encoding: 'utf8', shell: false, timeout: 30_000,
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home, PATH: home,
      APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      HM_CONFIG_DIR: path.join(home, 'config'), HM_BACKUP_DIR: path.join(home, 'backups'),
      HM_OFFLINE: '1', HM_DISABLE_HOST_DISCOVERY: '1', HM_NO_WELCOME: '1', NO_COLOR: '1',
    },
  });
  assert.ifError(result.error);
  return result;
}

for (const target of ['no-such-qa', 'hermes']) {
  for (const args of [['--json'], ['--format', 'json']]) {
    test(`#1346 doctor ${target} ${args.join(' ')} emits one JSON usage error without a general report`, (t) => {
      const { status, stdout, stderr } = doctor(t, target, ...args);
      assert.equal(status, 2);
      assert.equal(stderr, '');
      const error = JSON.parse(stdout);
      assert.deepEqual(validateCliJsonPayload('error', error).errors, []);
      assert.equal(error.ok, false);
      assert.equal(error.code, 'CONFLICTING_OPTIONS');
      assert.match(error.error, /hm doctor <id>.*text/);
      assert.match(error.hint, /hm doctor <id>/);
      assert.ok(!('summary' in error) && !('items' in error));
    });
  }
}

for (const args of [['--format', 'github'], ['--report']]) {
  test(`#1346 doctor hermes ${args.join(' ')} rejects the target without annotations or Markdown`, (t) => {
    const { status, stdout, stderr } = doctor(t, 'hermes', ...args);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /CONFLICTING_OPTIONS/);
    assert.match(stderr, /hm doctor <id>.*text/);
    assert.ok(stderr.includes(args.join(' ')));
  });
}

test('#1346 doctor --json still returns general diagnostics', (t) => {
  const { status, stdout } = doctor(t, '--json');
  assert.equal(status, 0);
  const report = JSON.parse(stdout);
  assert.deepEqual(validateCliJsonPayload('doctor', report).errors, []);
  assert.ok(report.summary && Array.isArray(report.items));
});

for (const args of [[], ['--format', 'text']]) {
  test(`#1346 native doctor still checks the target with ${args.join(' ') || 'default text'}`, (t) => {
    const { status, stdout, stderr } = doctor(t, 'no-such-qa', ...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /no-such-qa/);
    assert.match(stderr, /NOT_INSTALLED/);
  });
}

test('#1346 doctor --fix treats its positional argument as a diagnostic kind with JSON', (t) => {
  const { status, stdout } = doctor(t, '--fix', 'no-such-kind', '--dry-run', '--json');
  assert.equal(status, 2);
  const error = JSON.parse(stdout);
  assert.equal(error.code, 'INVALID_OPTION');
  assert.match(error.error, /Unknown Doctor diagnostic kind/);
});

test('#1346 cmdDoctor rejects target conflicts before the scan can observe cancellation', async () => {
  for (const args of [['--format=JSON'], ['--report', '--format', 'text'], ['--bug-report', '--json']]) {
    const ctx = createCliContext(parseCliArgs(['doctor', ...args, 'hermes']), { signal: AbortSignal.abort() });
    await assert.rejects(cmdDoctor(ctx), (err) =>
      err instanceof CliError && err.exitCode === 2 && err.code === 'CONFLICTING_OPTIONS' && /hm doctor <id>/.test(err.message)
    );
  }
});
