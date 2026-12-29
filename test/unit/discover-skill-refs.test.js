import assert from 'node:assert/strict';
import test from 'node:test';
import { downlevelSource, resolveSkillRefs } from '../../scripts/lib/discover-downlevel-versions.mjs';

const spec = downlevelSource({ skillRepo: 'example/skills' });
const row = (tag, length = 40) => 'a'.repeat(length) + '\trefs/tags/' + tag + '\n';

test('#1517 Git tag fallback keeps exact stable refs, numeric order and release window', () => {
  const refs = ['v1.9.0', '1.10.0', 'v1.11.0', 'v1.12.0-rc.1', 'latest', 'pkg/v2.0.0', '--help', 'v2.1.2;bad']
    .map((name) => row(name, 64)).join('').replaceAll('\n', '\r\n');
  assert.deepEqual(resolveSkillRefs(spec, refs), {
    status: 'resolved', source: 'skill', name: spec.name, current: '1.11.0', currentRef: 'v1.11.0',
    prior: '1.10.0', ref: '1.10.0', age: 1,
  });
  assert.equal(resolveSkillRefs(spec, refs, 99).ref, 'v1.9.0');
  assert.equal(resolveSkillRefs(spec, row('1.0.0')).reason, 'no-prior-release');
});

test('#1517 invalid or partial Git output cannot turn a failed lookup into a skip', () => {
  assert.equal(resolveSkillRefs(spec, row('1.0.0'), 0).status, 'failed');
  assert.equal(resolveSkillRefs({ ...spec, source: 'github' }, row('1.0.0')).status, 'failed');
  for (const refs of ['', 'private diagnostic\n', row('1.0.0', 39), row('1.0.0').replace('tags/', 'heads/'),
    row('1.0.0') + row('2.0.0').trimEnd(), row('1.0.0') + 'garbage\n']) {
    assert.deepEqual(resolveSkillRefs(spec, refs), {
      status: 'failed', source: 'skill', reason: 'invalid-metadata',
    });
  }
});
