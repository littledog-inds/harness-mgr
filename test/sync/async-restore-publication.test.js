import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';

test('#657 the first asynchronous Windows stage lookup waits for whoami without blocking', { skip: process.platform !== 'win32' }, async t => {
  // Use a separate module instance so a prior restore cannot satisfy this first lookup from cache.
  const { stagePrefixAsync } = await import('../../src/atomic-stage.js?cold-lookup');
  t.mock.method(fs.realpathSync, 'native', () => String.raw`C:\Windows`);
  let calls = 0;
  t.mock.method(childProcess, 'execFile', (command, args, opts, done) => {
    assert.equal(path.win32.basename(command), 'whoami.exe');
    calls++;
    setImmediate(() => done(null, '"fixture","S-1-5-21-1234"'));
  });
  const same = [stagePrefixAsync('rules.md', '.hm-tmp'), stagePrefixAsync('rules.md', '.hm-tmp')];
  const [first, second] = await Promise.all(same);
  assert.equal(calls, 1);
  assert.match(first, /^\.hm-tmp\.[0-9a-f]{32}$/);
  assert.equal(second, first);
});
