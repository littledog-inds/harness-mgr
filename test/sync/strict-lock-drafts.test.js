import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireWriterLock, OWNER_SCOPE, tryStrictWriterLockAsync } from '../../src/file-lock.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lock-draft-'));
  t.after(() => rmTemp(dir));
  return { dir, lock: path.join(dir, 'writer.lock') };
}

const strict = (lock, waitMs = 0) => acquireWriterLock(lock, { waitMs, requireDeadOwner: true });

test('#657 a synchronous writer reports contention immediately for its own async lock', async t => {
  const { lock } = fixture(t);
  let release;
  try {
    release = await tryStrictWriterLockAsync(lock);
  } catch (err) {
    if (err.code !== 'ENOTSUP') throw err;
    t.skip('this volume cannot publish a strict lock');
    return;
  }
  assert.ok(release);
  try {
    const token = fs.readFileSync(lock, 'utf8');
    assert.equal(token.split('.')[0], String(process.pid));
    const wait = t.mock.method(Atomics, 'wait');
    const helper = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('Unexpected helper'); });
    const links = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('No links'), { code: 'ENOTSUP' }); });
    assert.equal(strict(lock, 60), null);
    assert.equal(wait.mock.callCount(), 0);
    assert.equal(helper.mock.callCount(), 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), token);
    links.mock.restore();
    helper.mock.restore();
  } finally {
    await release();
  }
  const next = strict(lock);
  assert.ok(next);
  next();
});

test('#657 a synchronous writer can wait for another worker thread to release a strict lock', async t => {
  const { lock } = fixture(t);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const script = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { tryStrictWriterLockAsync } = await import(workerData.module);
    let release;
    try {
      release = await tryStrictWriterLockAsync(workerData.lock);
      if (!release) throw new Error('Worker failed to acquire the uncontended lock');
      parentPort.postMessage('acquired');
    } catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      parentPort.postMessage('unsupported');
    }
    if (release) {
      Atomics.wait(workerData.gate, 0, 0, 30000);
      await release();
    }`;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
    workerData: { lock, gate, module: new URL('../../src/file-lock.js', import.meta.url).href },
    execArgv: [],
  });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const signalRelease = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  try {
    const [state] = await once(worker, 'message');
    if (state === 'unsupported') {
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.equal(fs.readFileSync(lock, 'utf8').split('.')[0], String(process.pid));
    const wait = Atomics.wait;
    const waits = t.mock.method(Atomics, 'wait', (...args) => {
      // The holder is still active until the main thread reaches its contention wait.
      signalRelease();
      return wait(...args);
    });
    const release = strict(lock, 5000);
    assert.ok(release, 'another event loop can release the lock while this one waits');
    release();
    assert.ok(waits.mock.callCount() > 0);
  } finally {
    signalRelease();
    await exited;
  }
});

test('#657 a strict writer detects its own lock before async publication returns', async t => {
  const { lock } = fixture(t);
  const link = fs.promises.link;
  const waits = t.mock.method(Atomics, 'wait', () => 'timed-out');
  let checked = false;
  let linkUnavailable = false;
  t.mock.method(fs.promises, 'link', async (from, to) => {
    try { await link(from, to); }
    catch (err) { if (to === lock) linkUnavailable = true; throw err; }
    if (to === lock) {
      checked = true;
      assert.equal(strict(lock, 40), null);
      assert.equal(waits.mock.callCount(), 0);
    }
  });
  let release;
  try { release = await tryStrictWriterLockAsync(lock); }
  catch (err) { if (err.code !== 'ENOTSUP') throw err; }
  if (release) await release();
  if (linkUnavailable) t.skip('this checkpoint needs working hard links');
  else assert.ok(checked, 'restore must publish an owner before it returns');
});

test('#657 the same PID in a different scope keeps the normal contention wait', t => {
  const { lock } = fixture(t);
  const token = `${process.pid}.owner.other-scope`;
  fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => ++elapsed);
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
  assert.equal(strict(lock, 4), null);
  assert.ok(wait.mock.callCount() > 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), token);
});

for (const asyncLock of [false, true]) {
  const label = asyncLock ? 'asynchronous' : 'synchronous';
  const acquire = asyncLock ? tryStrictWriterLockAsync : strict;

  test(`#657 the ${label} owner drops its local token on release`, async t => {
    const { lock } = fixture(t);
    let release;
    try { release = await acquire(lock); }
    catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.ok(release);
    const token = fs.readFileSync(lock, 'utf8');
    let elapsed = 0;
    t.mock.method(performance, 'now', () => ++elapsed);
    const waits = t.mock.method(Atomics, 'wait', () => 'timed-out');
    assert.equal(strict(lock, 4), null);
    assert.equal(waits.mock.callCount(), 0);
    await release();
    fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
    assert.equal(strict(lock, 4), null);
    assert.ok(waits.mock.callCount() > 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), token);
  });

  test(`#657 a failed first write cleans up the ${label} writer's partial draft`, async t => {
    const { dir, lock } = fixture(t);
    const failure = Object.assign(new Error('Simulated full disk'), { code: 'ENOSPC' });
    if (asyncLock) {
      const open = fs.promises.open;
      t.mock.method(fs.promises, 'open', async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('.tmp')) {
          t.mock.method(handle, 'writeFile', async () => { await handle.write('partial'); throw failure; });
        }
        return handle;
      });
    } else {
      t.mock.method(fs, 'writeFileSync', fd => {
        assert.equal(typeof fd, 'number', 'the exclusive open must succeed before the first write');
        fs.writeSync(fd, 'partial');
        throw failure;
      });
    }
    await assert.rejects(async () => acquire(lock), { code: 'ENOSPC' });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test(`#657 an exclusive open failure preserves another writer's ${label} draft`, async t => {
    const { dir, lock } = fixture(t);
    // Force the randomly named draft to collide without relying on chance.
    const bytes = Buffer.alloc(8, 7);
    t.mock.method(crypto, 'randomBytes', () => bytes);
    const draft = `${lock}.${process.pid}.${bytes.toString('hex')}.${OWNER_SCOPE}.tmp`;
    fs.writeFileSync(draft, 'other writer', { flag: 'wx', mode: 0o600 });
    const existing = fs.readdirSync(dir).sort();
    assert.equal(await acquire(lock), null);
    assert.deepEqual(fs.readdirSync(dir).sort(), existing);
    assert.equal(fs.readFileSync(draft, 'utf8'), 'other writer');
  });
}
