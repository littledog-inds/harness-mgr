import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { knowledgePack } from '../helpers/knowledge-pack.js';
import { getAppVersion } from '../../src/app-version.js';
import { compatible, resolveValidated } from '../../src/knowledge-schema.js';
import {
  SUPPORTED_KNOWLEDGE_CAPABILITIES, resolveKnowledgeForHmVersion as resolve, validateKnowledgePack as validate,
} from '../../src/knowledge.js';

const snapshot = () => JSON.parse(fs.readFileSync(new URL('../../catalog/knowledge.json', import.meta.url), 'utf8'));

test('bundled snapshot is valid for this engine', () => {
  assert.ok(compatible(validate(snapshot()), getAppVersion()));
});

test('schema covers every section and all four platforms', () => {
  const pack = knowledgePack();
  assert.equal(pack.minHmVersion, '3.0.0');
  assert.equal(SUPPORTED_KNOWLEDGE_CAPABILITIES.size, 7);
  const validated = validate(pack);
  assert.ok(validated);
  const { resolved, stats, sections } = resolve(validated, '3.0.0');
  assert.equal(Object.keys(sections).length, 9);
  assert.deepEqual(resolved.runtimeRequirements[0].platforms, ['win32', 'darwin', 'linux', 'wsl']);
  assert.deepEqual(stats, { active: 9, skippedByVersion: 0, skippedByCapability: 0 });
  assert.equal(resolveValidated(validated, '3.0.0-rc.1', SUPPORTED_KNOWLEDGE_CAPABILITIES).stats.skippedByVersion, 9);
});

test('invalid and incompatible envelopes select the bundled snapshot', () => {
  const pack = { ...knowledgePack(), dataVersion: '2025.01.01', minHmVersion: '3.1.0', maxHmVersion: '4.0.0' };
  for (const invalid of [
    { schemaVersion: 2 }, { schemaVersion: '1' }, { dataVersion: '2026.02.29' }, { updatedAt: '2026-02-30T11:00:00Z' },
    { updatedAt: '2026-01-01T00:00:00+01:00' }, { minHmVersion: '3.1.0bad' }, { minHmVersion: '03.1.0' },
    { maxHmVersion: '3.1.0' }, { doctor: {} }, { runtimeRequirements: null }, { desktopApps: [{}] },
  ]) {
    assert.equal(validate({ ...pack, ...invalid }), null);
    assert.equal(resolve({ ...pack, ...invalid }, '3.2.0').resolved.dataVersion, snapshot().dataVersion);
  }
  for (const v of ['3.1.0-rc.1', '4.0.0', 'bad']) assert.equal(resolve(pack, v).resolved.dataVersion, snapshot().dataVersion);
  for (const v of ['3.1.0', '4.0.0-beta.2']) assert.equal(resolve(pack, v).resolved.dataVersion, pack.dataVersion);
});

test('min inclusive, max exclusive, version precedes capability and only entries count', () => {
  const pack = knowledgePack();
  pack.harnesses = [
    { id: 'a', hmVersion: { min: '3.1.0' }, requiresCapabilities: ['future.v2'] },
    { id: 'b', hmVersion: { max: '3.1.0' } },
    { id: 'c', hmVersion: { min: '3.1.0', max: '3.2.0' } },
  ];
  const at = resolve(pack, '3.1.0');
  assert.deepEqual(at.resolved.harnesses, [{ id: 'c' }]);
  assert.deepEqual(at.sections.harnesses, { active: 1, skippedByVersion: 1, skippedByCapability: 1 });
  assert.deepEqual(resolve(pack, '3.0.9').sections.harnesses, { active: 1, skippedByVersion: 2, skippedByCapability: 0 });
  assert.deepEqual(resolve(pack, '3.2.0', new Set(['future.v2'])).resolved.harnesses, [{ id: 'a' }]);
});

test('ordered patches drop future fields, identity and foreign keys without changing source', () => {
  const pack = knowledgePack();
  pack.harnesses[0].versionOverrides = [
    { patch: { id: 'other', brewCask: 'first', macAppNames: ['Wrong.app'], futureField: 2 } },
    { hmVersion: { min: '3.2.0' }, patch: { brewCask: 'second' } },
    { requiresCapabilities: ['future.v3'], patch: { brewCask: 'third' } },
  ];
  pack.doctor.limits[0].versionOverrides = [{ patch: { warnThreshold: 120, brewCask: 'bad' } }];
  const original = structuredClone(pack);
  const { resolved } = resolve(pack, '3.2.0');
  assert.equal(resolved.harnesses[0].id, 'demo');
  assert.equal(resolved.harnesses[0].brewCask, 'second');
  assert.equal(resolve(pack, '3.1.0').resolved.harnesses[0].brewCask, 'first');
  for (const k of ['futureField', 'macAppNames', 'versionOverrides']) assert.ok(!(k in resolved.harnesses[0]));
  assert.equal(resolved.doctor.limits[0].warnThreshold, 120);
  assert.ok(!('brewCask' in resolved.doctor.limits[0]));
  assert.deepEqual(pack, original);
});

test('reject unsafe content even in inactive overrides and ignored subtrees', () => {
  for (const patch of [
    ...['constructor', 'prototype', '__proto__', 'a\x1b'].map(k => ({ future: [{ [k]: 1 }] })),
    { homepage: 'http://example.org' }, { docsUrl: 'javascript:void(0)' }, { future: 'a\x9b' },
    { installWin: { cmd: 'cmd', args: ['/c', 'echo'] } }, { defaultInstall: { cmd: 'npx', args: ['pkg'] } },
    { installLinux: { cmd: 'npm', args: ['install', '-g', '--force'] } }, { command: 'bash' },
    { npmPackages: ['../pkg'] }, { brewCask: '--help' }, { wingetId: 'x & y' },
    { knownBrokenVersions: [{ reason: 'broken', docsUrl: 'file:///bad' }] },
  ]) {
    const pack = knowledgePack();
    pack.harnesses[0].versionOverrides = [{ requiresCapabilities: ['future.v2'], patch }];
    assert.equal(validate(pack), null, JSON.stringify(patch));
  }
  const pack = knowledgePack();
  pack.harnesses[0].defaultInstall = { cmd: 'npm', args: ['install', '-g', 'some-package'] };
  assert.ok(validate(pack));
  assert.equal(validate({ ...pack, extra: 'é'.repeat(262144) }), null);
});

test('only anchored portable paths with safe segments and known platforms pass', () => {
  const pack = knowledgePack();
  const app = pack.desktopApps[0];
  app.relativeExePaths = ['$HOME/.local/bin/tool', '$XDG_CONFIG_HOME/app', '$APPDATA/App Name/app.exe'];
  assert.ok(validate(pack));
  for (const p of ['/bin/tool', '../app', '$HOME/../x', '$HOME//app', '$HOME/./app', '$HOME/CON.exe',
    '$HOME/x:ads', '$LOCALAPPDATA\\x', '$HOME/%2e%2e/app', 'C:/app', '$OTHER/app', '$PROGRAMFILES/dir./app']) {
    app.relativeExePaths = [p];
    assert.equal(validate(pack), null, p);
  }
  app.relativeExePaths = [];
  pack.runtimeRequirements[0].platforms = ['unknown'];
  assert.equal(validate(pack), null);
});
