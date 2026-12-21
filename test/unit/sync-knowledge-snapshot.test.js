import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkKnowledgeCatalog } from '../../scripts/lint.mjs';
import { syncKnowledgeSnapshot, snapshotErrorMessage } from '../../scripts/sync-knowledge-snapshot.mjs';
import { MAX_KNOWLEDGE_BYTES } from '../../src/knowledge-schema.js';
import { DEFAULT_KNOWLEDGE_URL } from '../../src/knowledge-url.js';
import { createSandbox } from '../helpers/sandbox.js';
import { knowledgePack } from '../helpers/knowledge-pack.js';

const pack = knowledgePack();
const original = JSON.stringify(pack);
const published = JSON.stringify({ ...pack, futureSection: ['é'] }, null, 2) + '\n';

function fixture(t) {
  const { work, outsideDir } = createSandbox(t);
  const dir = path.join(work, 'catalog');
  const file = path.join(dir, 'knowledge.json');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, original, { mode: 0o600 });
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal);
    return new Response(published);
  };
  const run = (mode, options) => syncKnowledgeSnapshot({ repoRoot: work, env: {}, fetchFn, mode, ...options });
  return { run, dir, file, outsideDir, calls, read: () => fs.readFileSync(file, 'utf8') };
}

test('lint and sync accept compatible version ranges and reject an expired pack', async t => {
  const { run, dir } = fixture(t);
  const version = '3.1.0';
  for (const minHmVersion of [undefined, version]) {
    const bytes = JSON.stringify({ ...pack, minHmVersion, maxHmVersion: '4.0.0' });
    assert.equal(await run('sync', { version, fetchFn: async () => new Response(bytes) }), 'updated');
    assert.deepEqual(checkKnowledgeCatalog(path.dirname(dir), version), []);
    assert.equal(checkKnowledgeCatalog(path.dirname(dir), '4.0.0').length, 1);
    await assert.rejects(run('release', { version: '4.0.0' }), /incompatible bundled/);
  }
});

test('only the Contents API receives optional GitHub authorization', async t => {
  const { run } = fixture(t);
  for (const disabled of [false, true]) {
    const env = { GH_TOKEN: 'fixture', HM_NO_GITHUB_AUTH: disabled ? '1' : '0' };
    const seen = [];
    const fetchFn = async (url, { headers }) => {
      seen.push([new URL(url).hostname, new Headers(headers).has('authorization')]);
      return new Response(original);
    };
    assert.equal(await run('check', { env, fetchFn }), 'current');
    assert.deepEqual(seen, [['raw.githubusercontent.com', false], ['api.github.com', !disabled]]);
  }
});

test('sync compares two fixed HTTPS sources and atomically publishes the original bytes', async t => {
  const { run, dir, file, read, calls } = fixture(t);
  const before = fs.statSync(file, { bigint: true });
  assert.equal(await run('sync', { env: { HM_KNOWLEDGE_URL: 'http://example.invalid' } }), 'updated');
  assert.deepEqual(calls, [DEFAULT_KNOWLEDGE_URL,
    'https://api.github.com/repos/littledog-inds/harness-mgr-data/contents/knowledge.json?ref=main']);
  assert.equal(read(), published);
  const after = fs.statSync(file, { bigint: true });
  assert.notEqual(after.ino, before.ino);
  if (process.platform !== 'win32') assert.equal(after.mode & 0o777n, 0o600n);
  assert.deepEqual(fs.readdirSync(dir), ['knowledge.json']);
  for (const mode of ['check', 'dry-run', 'release', 'sync']) assert.equal(await run(mode), 'current');
  assert.equal(fs.statSync(file, { bigint: true }).ino, after.ino);
});

test('--check and the release gate reject byte drift, --dry-run previews it, none writes', async t => {
  const { run, read } = fixture(t);
  const fetchFn = async () => new Response(original + '\n');
  for (const mode of ['check', 'release']) await assert.rejects(run(mode, { fetchFn }), /drift/);
  assert.equal(await run('dry-run', { fetchFn }), 'would update');
  assert.equal(read(), original);
});

test('reject mismatched SHA-256, malformed UTF-8, JSON, schema, incompatible and oversized packs', async t => {
  const { run, read } = fixture(t);
  await assert.rejects(run('sync', { fetchFn: async url =>
    new Response(url === DEFAULT_KNOWLEDGE_URL ? published : original) }), /SHA-256/);
  for (const body of ['{', '{}', Buffer.from(original.replace('demo', 'invalid-byte-ÿ'), 'latin1'),
    JSON.stringify({ ...pack, minHmVersion: '999.0.0' }),
    JSON.stringify({ ...pack, desktopApps: [{ id: 'demo', appxFamilyName: '*' }] }),
    original.padEnd(MAX_KNOWLEDGE_BYTES + 1)]) {
    await assert.rejects(run('sync', { fetchFn: async () => new Response(body) }), /Invalid|exceeds/);
    assert.equal(read(), original);
  }
});

test('reject redirects, HTTP failures, TLS errors and oversized declared lengths even for releases', async t => {
  const { run, read } = fixture(t);
  for (const status of [301, 302, 307, 308, 403, 404, 500]) {
    let calls = 0;
    await assert.rejects(run('release', { fetchFn: async () => {
      calls++;
      return new Response('', { status, headers: { Location: 'http://example.invalid' } });
    } }), /HTTP/);
    assert.equal(calls, 1);
  }
  await assert.rejects(run('release', { fetchFn: async () => new Response(original, {
    headers: { 'Content-Length': String(MAX_KNOWLEDGE_BYTES + 1) },
  }) }), /exceeds/);
  await assert.rejects(run('release', { fetchFn: async () => { throw new Error('private detail'); } }),
    err => !snapshotErrorMessage(err).includes('private detail'));
  assert.equal(read(), original);
});

test('only releases tolerate offline mode and network outages, and still require a valid local snapshot', async t => {
  const { run, file, calls } = fixture(t);
  const env = { HM_OFFLINE: '1' };
  assert.equal(await run('release', { env }), 'offline');
  for (const mode of ['sync', 'check', 'dry-run']) await assert.rejects(run(mode, { env }), /Offline/);
  assert.deepEqual(calls, []);
  const fetchFn = async () => { throw Object.assign(new Error('offline'), { code: 'ENETUNREACH' }); };
  assert.equal(await run('release', { fetchFn }), 'offline');
  for (const code of ['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET']) {
    const failure = async () => { throw new TypeError('fetch failed', { cause: { code } }); };
    assert.equal(await run('release', { fetchFn: failure }), 'offline');
    await assert.rejects(run('sync', { fetchFn: failure }), /unreachable/);
  }
  await assert.rejects(run('check', { fetchFn }), /unreachable/);
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  await assert.rejects(run('release', { env }), /Invalid/);
  fs.unlinkSync(file);
  await assert.rejects(run('release', { env }), /Invalid/);
  assert.equal(await run('sync'), 'updated');
});

test('reject a replaced catalog directory even when the destination bytes match', async t => {
  const { run, dir, file, read } = fixture(t);
  await assert.rejects(run('sync', { fetchFn: async url => {
    if (url === DEFAULT_KNOWLEDGE_URL) {
      fs.renameSync(dir, dir + '-old');
      fs.mkdirSync(dir);
      fs.writeFileSync(file, original, { mode: 0o600 });
    }
    return new Response(published);
  } }), /directory changed/);
  assert.equal(read(), original);
});

test('sync preserves a concurrent local edit', async t => {
  const { run, file, read } = fixture(t);
  await assert.rejects(run('sync', { fetchFn: async () => {
    fs.writeFileSync(file, 'concurrent change', { mode: 0o600 });
    return new Response(published);
  } }));
  assert.equal(read(), 'concurrent change');
});

test('refuse linked catalog directories and snapshot leaves before download', async t => {
  const { run, dir, file, outsideDir, calls } = fixture(t);
  const target = path.join(outsideDir, 'knowledge.json');
  fs.renameSync(file, target);
  if (process.platform !== 'win32') {
    fs.symlinkSync(target, file);
    await assert.rejects(run('sync'), /safely read/);
    fs.unlinkSync(file);
  }
  fs.rmdirSync(dir);
  fs.symlinkSync(outsideDir, dir, 'junction');
  await assert.rejects(run('sync'), /regular catalog/);
  assert.deepEqual(calls, []);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
});

test('CLI rejects conflicting modes and refuses offline --check', () => {
  const script = fileURLToPath(new URL('../../scripts/sync-knowledge-snapshot.mjs', import.meta.url));
  for (const [args, status] of [[['--dry-run', '--check'], 2], [['--unknown'], 2], [['--check'], 1]]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      shell: false, encoding: 'utf8', env: { ...process.env, HM_OFFLINE: '1' },
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, status === 2 ? /Usage/ : /Offline/);
  }
});
