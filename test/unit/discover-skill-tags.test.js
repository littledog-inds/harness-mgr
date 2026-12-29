import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_CAPTURE_BYTES } from '../../scripts/discover-live-install-qa.mjs';
import { resolveDownlevelVersion, resolveSkillRefs } from '../../scripts/lib/discover-downlevel-versions.mjs';

const skill = { skillRepo: 'example/skills' };
const ref = (tag) => 'a'.repeat(40) + '\trefs/tags/' + tag + '\r\n';
const http = (status, headers) => async () => new Response('private response', { status, headers });

test('#1516 skill tag fallback preserves exact refs, numeric order and release window', async () => {
  for (const [status, headers] of [[403, { 'x-ratelimit-remaining': '0' }], [403, { 'retry-after': '60' }], [429], [503]]) {
    let calls = 0;
    const response = await http(status, headers)();
    const pin = await resolveDownlevelVersion(skill, {
      maxAgeReleases: 2, fetchImpl: async () => response,
      runCmd: async () => {
        calls++;
        return { code: 0, timedOut: false,
          stdout: ['v1.9.1', 'v1.10.0', 'v1.8.0', 'v1.11.0-rc.1', 'latest', 'other/v3.0.0'].map(ref).join('') };
      },
    });
    assert.equal(calls, 1);
    assert.ok(response.bodyUsed);
    assert.deepEqual(pin, { status: 'resolved', source: 'skill', name: skill.skillRepo,
      prior: '1.8.0', current: '1.10.0', ref: 'v1.8.0', currentRef: 'v1.10.0', age: 2 });
  }
});

test('#1516 Git cannot mask permanent HTTP errors or replace other registries', async () => {
  let calls = 0;
  const runCmd = async () => { calls++; throw new Error('unexpected'); };
  for (const [item, status] of [[skill, 401], [skill, 403], [skill, 404], [{ npmPkg: 'example' }, 429],
    [{ latestSource: { type: 'github', repo: skill.skillRepo } }, 503]]) {
    const result = await resolveDownlevelVersion(item, { fetchImpl: http(status), runCmd });
    assert.equal(result.reason, 'registry-http');
    assert.equal(result.status, 'failed');
  }
  const ok = await resolveDownlevelVersion(skill, { fetchImpl: async () => Response.json([]), runCmd });
  assert.equal(ok.reason, 'no-stable-current');
  assert.equal(calls, 0);
});

test('#1516 only a complete successful Git response proves missing tags', async () => {
  for (const result of [{ code: 1 }, { code: -1 }, { timedOut: true }, { stdout: 'malformed\n' },
    { stdout: ref('v1.0.0').trimEnd() }, { stdout: ref('v1.0.0') + 'truncated' },
    { stdout: ref('v1.0.0').repeat(Math.ceil(MAX_CAPTURE_BYTES / ref('v1.0.0').length)) }]) {
    const pin = await resolveDownlevelVersion(skill, {
      fetchImpl: http(429), runCmd: async () => ({ code: 0, timedOut: false, stdout: '', stderr: 'private', ...result }),
    });
    assert.equal(pin.status, 'failed');
    assert.equal(pin.httpStatus, 429);
    assert.doesNotMatch(JSON.stringify(pin), /private/);
  }
});

test('#1516 abort during fallback discards the result and never selects a pin', async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const git = Promise.withResolvers();
  const pending = resolveDownlevelVersion(skill, {
    fetchImpl: http(503), signal: controller.signal,
    runCmd: () => { started.resolve(); return git.promise; },
  });
  await Promise.race([started.promise, pending.then(() => assert.fail('expected Git lookup'))]);
  controller.abort();
  git.resolve({ code: 0, timedOut: false, stdout: ref('v1.0.0') + ref('v2.0.0') });
  assert.deepEqual(await pending, { status: 'failed', source: 'skill', reason: 'cancelled' });
});

test('#1516 a secondary GitHub limit can leave quota and omit Retry-After', async () => {
  const pin = await resolveDownlevelVersion(skill, {
    fetchImpl: async () => Response.json({ message: 'You have exceeded a secondary rate limit.' },
      { status: 403, headers: { 'x-ratelimit-remaining': '10' } }),
    runCmd: async () => ({ code: 0, stdout: '', timedOut: false }),
  });
  assert.equal(pin.reason, 'no-stable-current');
  for (const message of ['Access denied', 'secondary rate limit' + 'x'.repeat(8192)]) {
    const denied = await resolveDownlevelVersion(skill, {
      fetchImpl: async () => Response.json({ message }, { status: 403 }),
      runCmd: async () => ({ code: 0, stdout: '', timedOut: false }),
    });
    assert.equal(denied.reason, 'registry-http');
  }
});

test('#1516 unrelated Unicode tags do not invalidate stable releases', async () => {
  const pin = await resolveDownlevelVersion(skill, {
    fetchImpl: http(429),
    runCmd: async () => ({ code: 0, timedOut: false, stdout: ref('a\u00a0b') + ref('v1.0.0') + ref('v1.1.0') }),
  });
  assert.equal(pin.ref, 'v1.0.0');
});

test('#1516 a Git timeout retains the original HTTP status', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pin = await resolveDownlevelVersion(skill, {
    fetchImpl: http(429),
    runCmd: async () => {
      t.mock.timers.tick(30_000);
      return { code: -1, stdout: '', timedOut: true };
    },
  });
  assert.equal(pin.reason, 'registry-timeout');
  assert.equal(pin.httpStatus, 429);
});

test('#1516 cancellation during HTTP body cleanup takes precedence for all registries', async () => {
  for (const item of [skill, { npmPkg: 'example' }]) {
    const controller = new AbortController();
    const body = new ReadableStream({ cancel: () => controller.abort() });
    const pin = await resolveDownlevelVersion(item, {
      signal: controller.signal, fetchImpl: async () => new Response(body, { status: 429 }),
    });
    assert.equal(pin.reason, 'cancelled');
  }
});

const repo = 'example/skills';
const spec = { source: 'skill', name: repo };
const line = (name) => 'a'.repeat(40) + '\trefs/tags/' + name + '\n';

test('#1514 Git tag lookup uses the same numeric release window and exact refs on LF and CRLF', () => {
  const refs = ['v1.10.0', '2.0.0-beta', '1.9.0', 'v1.8.0', 'latest', 'other/v3.0.0', 'release\u00a0notes', 'release\u2028notes'].map(line).join('');
  for (const data of [refs, refs.replaceAll('\n', '\r\n')]) {
    assert.deepEqual(resolveSkillRefs(spec, data, 1), {
      status: 'resolved', source: 'skill', name: repo, prior: '1.9.0', current: '1.10.0',
      ref: '1.9.0', currentRef: 'v1.10.0', age: 1,
    });
    assert.equal(resolveSkillRefs(spec, data, 3).ref, 'v1.8.0');
  }
});

test('#1514 only complete Git listings can establish a missing release', () => {
  for (const refs of ['unexpected\n', line('1.0.0').trimEnd(), line('v1.0.0') + 'bad\n',
    line('v1.0.0').replace('tags/', 'heads/'), line('bad tag'), line('bad\ttag'), line('tag').repeat(40000)]) {
    assert.deepEqual(resolveSkillRefs(spec, refs, 1), { status: 'failed', source: 'skill', reason: 'invalid-metadata' });
  }
  assert.equal(resolveSkillRefs(spec, '', 1).reason, 'invalid-metadata');
  assert.equal(resolveSkillRefs(spec, line('v1.0.0'), 1).reason, 'no-prior-release');
});

test('#1514 only skill rate limits and server errors trigger Git lookups', async () => {
  for (const item of [{ npmPkg: 'fixture' }, { githubRepo: repo }, { skillRepo: repo }]) {
    for (const status of [401, 403, 404, 429, 500, 502, 503]) {
      const res = new Response('private detail', { status, headers: { 'x-ratelimit-remaining': '0' } });
      let calls = 0;
      const result = await resolveDownlevelVersion(item, {
        fetchImpl: async () => res,
        runCmd: async () => { calls++; return { code: 1, timedOut: false, stderr: 'private detail' }; },
      });
      const retry = item.skillRepo && ![401, 404].includes(status);
      assert.equal(res.bodyUsed, true);
      assert.equal(calls, retry ? 1 : 0);
      assert.equal(result.status, 'failed');
      assert.equal(result.httpStatus, status);
      assert.equal(result.reason, retry ? 'registry-unavailable' : 'registry-http');
    }
  }
});
