/**
 * #554: the schema-driven coverage guard and invalid-argument generator used by
 * `scripts/e2e-mcp-smoke.mjs`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MCP_TOOL_DEFINITIONS, validateSchemaValue } from '../../src/mcp-server.js';
import { MCP_WRITE_TOOL_DEFINITIONS } from '../../src/mcp-server-tools.js';
import { evaluateMcpCoverage, invalidProbes } from '../../scripts/lib/mcp-e2e-coverage.mjs';

const tool = (name, properties = {}, required) => ({
  name,
  inputSchema: { type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false },
});
const SAMPLE = [
  tool('t_bare'),
  tool(
    't_opts',
    {
      flag: { type: 'boolean' },
      mode: { type: 'string', enum: ['a', 'b'] },
      limit: { type: 'integer', minimum: 1, maximum: 9 },
      id: { type: 'string', minLength: 1, maxLength: 4 },
    },
    ['id']
  ),
];
const FULL = [
  { name: 't_bare', args: {} },
  { name: 't_opts', args: { id: 'x', flag: true, mode: 'a', limit: 1 } },
  { name: 't_opts', args: { id: 'x', flag: false, mode: 'b', limit: 9 } },
];

test('#554: complete coverage reports nothing', () => {
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, {}), []);
});

test('#554: an uncalled tool, property, enum value, boolean branch, or integer bound fails', () => {
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, [{ name: 't_opts', args: { id: 'x', flag: true, mode: 'a', limit: 5 } }], {}), [
    'uncovered: t_bare',
    'uncovered: t_opts.flag=false',
    'uncovered: t_opts.mode=b',
    'uncovered: t_opts.limit=1',
    'uncovered: t_opts.limit=9',
  ]);
});

test('#554: a new tool or parameter cannot ship without a case', () => {
  const grown = [...SAMPLE, tool('t_new')];
  grown[1] = tool('t_opts', { ...SAMPLE[1].inputSchema.properties, fresh: { type: 'string' } }, ['id']);
  assert.deepEqual(evaluateMcpCoverage(grown, FULL, {}), ['uncovered: t_opts.fresh', 'uncovered: t_new']);
});

test('#554: a justified skip covers a property and its branches; stale or empty skips fail', () => {
  const cases = [FULL[0], { name: 't_opts', args: { id: 'x', mode: 'a', limit: 1 } }, { name: 't_opts', args: { id: 'x', limit: 9 } }];
  const reason = 'needs a live host probe that CI cannot provide';
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, cases, { 't_opts.flag': reason, 't_opts.mode=b': reason }), []);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, { 't_opts.gone': reason }), ['stale skip: t_opts.gone']);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, { 't_opts.flag': reason }), ['stale skip: t_opts.flag']);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, cases, { 't_opts.flag': '', 't_opts.mode=b': reason }), [
    'skip without a reason: t_opts.flag',
  ]);
});

test('#554: every generated probe is rejected by the real validator for every shipped tool', () => {
  for (const def of [...MCP_TOOL_DEFINITIONS, ...MCP_WRITE_TOOL_DEFINITIONS]) {
    const base = def.name === 'hm_doctor_explain' ? { kind: 'config-syntax' } : def.inputSchema.required?.includes('id') ? { id: 'x' } : {};
    assert.equal(validateSchemaValue(base, def.inputSchema).ok, true, `${def.name} base arguments are valid`);
    const probes = invalidProbes(def, base);
    assert.ok(probes.some((p) => p.label === 'unknown property'), def.name);
    for (const prop of Object.keys(def.inputSchema.properties || {})) {
      assert.ok(probes.some((p) => p.label.startsWith(`${prop}: `)), `${def.name}.${prop} has a probe`);
    }
    for (const { label, args } of probes) {
      assert.equal(validateSchemaValue(args, def.inputSchema).ok, false, `${def.name} ${label}`);
    }
  }
});

test('#554: probes cover wrong type, bounds, lengths, enum, and missing required', () => {
  const labels = invalidProbes(SAMPLE[1], { id: 'x' }).map((p) => p.label);
  for (const label of [
    'flag: wrong type',
    'mode: wrong type',
    'mode: invalid enum',
    'limit: wrong type',
    'limit: non-integer',
    'limit: below minimum',
    'limit: above maximum',
    'id: too short',
    'id: too long',
    'id: missing required',
    'prototype key',
  ]) {
    assert.ok(labels.includes(label), label);
  }
});

test('#554: an integer enum gets an invalid-enum probe', () => {
  const probe = invalidProbes(tool('t', { n: { type: 'integer', enum: [1, 2] } })).find((p) => p.label === 'n: invalid enum');
  assert.deepEqual(probe?.args, { n: 3 });
});

test('#554: a property type the generator does not know fails loudly', () => {
  assert.throws(() => invalidProbes(tool('t', { list: { type: 'array' } })), /t\.list: no invalid probe for type "array"/);
});
