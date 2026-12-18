import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadSyncBaselines, saveSyncBaselines, setBaselineEntry } from '../../src/sync/drift-store.js';
import { rmTemp } from '../helpers/rm-temp.js';

function sandbox(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-baseline-657-'));
  t.after(() => rmTemp(configDir));
  return { configDir, baselinesPath: path.join(configDir, 'sync-baselines.json') };
}

const diskHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

for (const initiallyExists of [false, true]) {
  test(`#657 repeat baseline saves track the published bytes when the file starts ${initiallyExists ? 'present' : 'absent'}`, t => {
    const opts = sandbox(t);
    const file = opts.baselinesPath;
    if (initiallyExists) fs.writeFileSync(file, '{"schemaVersion":1,"entries":{}}', { mode: 0o600 });
    const store = loadSyncBaselines(opts);
    assert.equal(store.ok, true);
    assert.equal(store.expectedHash, initiallyExists ? diskHash(file) : null);
    const target = path.join(opts.configDir, 'rules.md');
    for (const digit of ['1', '2']) {
      const sha256 = digit.repeat(64);
      setBaselineEntry(store, target, { kind: 'rules', targetId: 'gemini', sourcePath: target, sha256 });
      const result = saveSyncBaselines(store);
      assert.equal(result.ok, true, result.error);
      assert.equal(Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).entries)[0].sha256, sha256);
      assert.equal(store.expectedHash, diskHash(file));
    }

    const lastPublished = store.expectedHash;
    const competing = '{"schemaVersion":1,"entries":{}}\n';
    fs.writeFileSync(file, competing, { mode: 0o600 });
    assert.notEqual(diskHash(file), lastPublished);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(saveSyncBaselines(store).ok, false);
      assert.equal(store.expectedHash, lastPublished);
      assert.equal(fs.readFileSync(file, 'utf8'), competing);
    }
  });
}

test('#657 a frozen loaded baseline store remains reusable and detects competing edits', t => {
  const opts = sandbox(t);
  const store = Object.freeze(loadSyncBaselines(opts));
  assert.equal(saveSyncBaselines(store).ok, true);
  const target = path.join(opts.configDir, 'rules.md');
  setBaselineEntry(store, target, { kind: 'rules', targetId: 'gemini', sourcePath: target, sha256: '3'.repeat(64) });
  assert.equal(saveSyncBaselines(store).ok, true);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(opts.baselinesPath, 'utf8')).entries)[0].sha256, '3'.repeat(64));
  const competing = '{"schemaVersion":1,"entries":{}}\n';
  fs.writeFileSync(opts.baselinesPath, competing, { mode: 0o600 });
  assert.equal(saveSyncBaselines(store).ok, false);
  assert.equal(fs.readFileSync(opts.baselinesPath, 'utf8'), competing);
});

test('#657 a hand-built baseline store can still save without a revision field', t => {
  const opts = sandbox(t);
  const store = Object.freeze({ entries: {} });
  assert.equal(saveSyncBaselines(store, opts).ok, true);
  assert.equal(saveSyncBaselines(store, opts).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(opts.baselinesPath, 'utf8')).entries, {});
});
