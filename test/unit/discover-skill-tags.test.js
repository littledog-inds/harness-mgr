import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDownlevelVersion } from '../../scripts/lib/discover-downlevel-versions.mjs';

const item = { skillRepo: 'example/skills' };
const oid = 'a'.repeat(40);
const limited = () => new Response('private diagnostic', { status: 429 });

test('transient tag HTTP errors use Git once and preserve stable ref spelling and release age', async () => {
  const refs = ['v1.9.0', '1.10.0', 'v2.0.0', 'nightly', 'v3.0.0-rc.1', 'other/v4.0.0', 'release\u00a0notes'];
  for (const status of [403, 408, 429, 500, 502, 503, 504]) {
    const calls = [];
    const response = new Response('private diagnostic', { status });
    const result = await resolveDownlevelVersion(item, {
      maxAgeReleases: 2, fetchImpl: () => response,
      listSkillTags: (repo) => {
        calls.push(repo);
        return refs.map(ref => oid + '\trefs/tags/' + ref + '\r\n').join('');
      },
    });
    assert.deepEqual(calls, [item.skillRepo], String(status));
    assert.equal(response.bodyUsed, true);
    assert.deepEqual(result, { status: 'resolved', source: 'skill', name: item.skillRepo,
      prior: '1.9.0', current: '2.0.0', ref: 'v1.9.0', currentRef: 'v2.0.0', age: 2 });
  }
});

test('only a successful Git listing can establish that a skill has no eligible tag pair', async () => {
  for (const [stdout, status, reason] of [
    ['', 'unpinnable', 'no-stable-current'],
    [oid + '\trefs/tags/nightly\n', 'unpinnable', 'no-stable-current'],
    [oid + '\trefs/tags/v1.0.0\n', 'unpinnable', 'no-prior-release'],
    [null, 'failed', 'registry-http'],
    ['private diagnostic\n', 'failed', 'invalid-metadata'],
    [oid + '\trefs/tags/1.0.0', 'failed', 'invalid-metadata'],
    [oid + '\trefs/heads/1.0.0\n', 'failed', 'invalid-metadata'],
  ]) {
    assert.deepEqual(await resolveDownlevelVersion(item, { fetchImpl: limited, listSkillTags: () => stdout }),
      { status, source: 'skill', reason });
  }
});

test('permanent errors, other registries, successful responses and cancellation bypass Git', async () => {
  let calls = 0;
  const listSkillTags = () => { calls++; return ''; };
  for (const [target, status] of [[item, 401], [item, 404], [{ npmPkg: 'sample' }, 503],
    [{ githubRepo: item.skillRepo }, 429], [{ pypiPackage: 'sample' }, 403]]) {
    const result = await resolveDownlevelVersion(target, {
      fetchImpl: () => new Response(null, { status }), listSkillTags,
    });
    assert.equal(result.reason, 'registry-http');
  }
  assert.equal((await resolveDownlevelVersion(item, {
    fetchImpl: () => Response.json([]), listSkillTags,
  })).reason, 'no-stable-current');
  const controller = new AbortController();
  const response = new Response(new ReadableStream({ cancel: () => controller.abort() }), { status: 429 });
  assert.equal((await resolveDownlevelVersion(item, {
    fetchImpl: () => response, signal: controller.signal, listSkillTags,
  })).reason, 'cancelled');
  assert.equal(calls, 0);
});

test('cancellation during Git lookup takes precedence over a late empty listing', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const listing = Promise.withResolvers();
  const result = resolveDownlevelVersion(item, {
    signal: controller.signal, fetchImpl: limited,
    listSkillTags: () => { started.resolve(); return listing.promise; },
  });
  await started.promise;
  controller.abort();
  listing.resolve('');
  assert.deepEqual(await result, { status: 'failed', source: 'skill', reason: 'cancelled' });
});
