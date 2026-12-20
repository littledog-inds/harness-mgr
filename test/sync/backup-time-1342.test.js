import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBeforeLocalTime } from '../../src/backup-time.js';
import { resolveSnapshotRefFromList } from '../../src/backup-refs.js';

// Node runs this file in isolation. Set TZ in Node (also supported on Windows),
// without shell syntax, and restore it after each synchronous test.
function useZone(t, zone) {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = zone;
}

function expectInvalid(input, nowMs) {
  const result = parseBeforeLocalTime(input, nowMs);
  assert.equal(result.ok, false, input);
  assert.equal(result.code, 'EINVAL');
  assert.equal('cutoffMs' in result, false);
  return result.error;
}

function expectCutoff(input, expected, nowMs) {
  assert.deepEqual(parseBeforeLocalTime(input, nowMs), { ok: true, cutoffMs: Date.parse(expected) }, input);
}

test('#1342 fall-back rejects both local separators and time-only input, with two usable offsets', (t) => {
  useZone(t, 'America/New_York');
  // The UTC date is already the next day.
  const now = Date.parse('2024-11-04T02:00Z');
  for (const input of ['2024-11-03 01:30', '2024-11-03T01:30:00', '1:30', '01:30:00']) {
    const error = expectInvalid(input, now);
    assert.match(error, /ambiguous/i);
    assert.match(error, /choose/i);
    assert.match(error, /before:2024-11-03T01:30:00-04:00/);
    assert.match(error, /before:2024-11-03T01:30:00-05:00/);
  }
  expectCutoff('2024-11-03 00:59:59.999', '2024-11-03T04:59:59.999Z');
  expectCutoff('2024-11-03 02:00', '2024-11-03T07:00Z');
});

test('#1342 each suggested cutoff preserves milliseconds and selects a distinct snapshot', (t) => {
  useZone(t, 'America/New_York');
  const snapshots = [
    { id: 'second', createdAt: '2024-11-03T06:30:12.122Z' },
    { id: 'first', createdAt: '2024-11-03T05:30:12.122Z' },
  ];
  const result = resolveSnapshotRefFromList('before:2024-11-03T01:30:12.123', snapshots);
  assert.equal(result.code, 'EINVAL');
  assert.equal('id' in result, false);
  const refs = result.error.match(/before:[\dT:.+-]+/g);
  assert.deepEqual(refs, ['before:2024-11-03T01:30:12.123-04:00', 'before:2024-11-03T01:30:12.123-05:00']);
  assert.deepEqual(refs.map((ref) => resolveSnapshotRefFromList(ref, snapshots).id), ['first', 'second']);
});

test('#1342 spring-forward gaps have no cutoff or candidates, with valid instants on both sides', (t) => {
  useZone(t, 'America/New_York');
  const now = Date.parse('2024-03-10T12:00Z');
  for (const input of ['2024-03-10 02:00', '2024-03-10T02:59:59.999', '02:30:01']) {
    const error = expectInvalid(input, now);
    assert.match(error, /does not exist/i);
    assert.doesNotMatch(error, /ambiguous|before:/i);
  }
  expectCutoff('2024-03-10 01:59:59.999', '2024-03-10T06:59:59.999Z');
  expectCutoff('2024-03-10 03:00', '2024-03-10T07:00Z');
  for (const input of ['2024-02-30', '2024-02-30 12:00', '24:00', '01:20:60', '2024-03-10T02:30+24:00']) {
    assert.match(expectInvalid(input, now), /invalid/i);
  }
});

test('#1342 date-only references check local midnight, including skipped dates', (t) => {
  useZone(t, 'America/Havana');
  const repeated = expectInvalid('2024-11-03');
  assert.match(repeated, /before:2024-11-03T00:00:00-04:00/);
  assert.match(repeated, /before:2024-11-03T00:00:00-05:00/);
  assert.match(expectInvalid('2024-03-10'), /does not exist/i);
  expectCutoff('2024-03-11', '2024-03-11T04:00Z');
  process.env.TZ = 'Pacific/Apia';
  assert.match(expectInvalid('2011-12-30'), /does not exist/i);
});

test('#1342 half-hour transitions use the actual offsets', (t) => {
  useZone(t, 'Australia/Lord_Howe');
  const repeated = expectInvalid('2024-04-07 01:45:00.5');
  assert.ok(repeated.includes('before:2024-04-07T01:45:00.5+11:00'), repeated);
  assert.ok(repeated.includes('before:2024-04-07T01:45:00.5+10:30'), repeated);
  assert.match(expectInvalid('2024-10-06 02:15'), /does not exist/i);
  expectCutoff('2024-10-06 02:30', '2024-10-05T15:30Z');
});

test('#1342 explicit offsets, UTC, and elapsed durations bypass local transitions', (t) => {
  useZone(t, 'America/New_York');
  expectCutoff('2024-11-03T01:30-04:00', '2024-11-03T05:30Z');
  expectCutoff('2024-11-03T01:30-05:00', '2024-11-03T06:30Z');
  expectCutoff('2024-11-03T01:30Z', '2024-11-03T01:30Z');
  expectCutoff('2024-03-10 02:30:12.3z', '2024-03-10T02:30:12.300Z');
  expectCutoff('2024-03-10T02:30+05:45', '2024-03-09T20:45Z');
  expectCutoff('2h', '2024-11-03T05:30Z', Date.parse('2024-11-03T07:30Z'));
  expectCutoff('3d', '2024-03-08T07:30Z', Date.parse('2024-03-11T07:30Z'));
  expectCutoff('30M ago', '2024-03-10T06:45Z', Date.parse('2024-03-10T07:15Z'));
  process.env.TZ = 'UTC';
  expectCutoff('2024-11-03T01:30', '2024-11-03T01:30Z');
  expectCutoff('2024-03-10 02:30', '2024-03-10T02:30Z');
});

test('#1342 historical offsets with seconds produce parseable UTC alternatives', (t) => {
  useZone(t, 'Europe/Paris');
  const repeated = expectInvalid('1911-03-10 23:55');
  assert.ok(repeated.includes('before:1911-03-10T23:45:39.000Z'), repeated);
  assert.ok(repeated.includes('before:1911-03-10T23:55:00+00:00'), repeated);
});

test('#1342 an unavailable Temporal zone fails closed for local times only', { skip: !globalThis.Temporal }, (t) => {
  t.mock.method(globalThis.Temporal.Now, 'timeZoneId', () => 'Invalid/Zone');
  assert.match(expectInvalid('2024-11-03 01:30'), /specify a UTC offset/i);
  expectCutoff('2024-11-03T01:30-05:00', '2024-11-03T06:30Z');
  expectCutoff('2h', '2024-11-03T05:30Z', Date.parse('2024-11-03T07:30Z'));
});
