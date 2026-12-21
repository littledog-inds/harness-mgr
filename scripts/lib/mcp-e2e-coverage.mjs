// Schema-driven helpers for `scripts/e2e-mcp-smoke.mjs` (#554), mirroring the flag coverage guard
// in `scripts/cli-matrix.mjs`. Both take tool definitions as returned by a live `tools/list`.

/** Values of a property that each need their own live call. */
function requiredBranches(schema) {
  if (schema.enum) return schema.enum;
  if (schema.type === 'boolean') return [true, false];
  return [schema.minimum, schema.maximum].filter((v) => v !== undefined);
}

/**
 * @param {{ name: string, inputSchema: any }[]} tools
 * @param {{ name: string, args: Record<string, unknown> }[]} calls Successful live calls only.
 * @param {Record<string, string>} skips `tool`, `tool.prop`, or `tool.prop=value` -> justification.
 * @returns {string[]} One line per gap; empty when every tool, property, and branch is covered.
 */
export function evaluateMcpCoverage(tools, calls, skips) {
  const failures = [];
  const used = new Set();
  const check = (id, covered) => {
    if (Object.hasOwn(skips, id)) {
      used.add(id);
      if (covered) failures.push(`stale skip: ${id}`);
      else if (!skips[id]?.trim()) failures.push(`skip without a reason: ${id}`);
      return false;
    }
    if (!covered) failures.push(`uncovered: ${id}`);
    return covered;
  };
  for (const { name, inputSchema } of tools) {
    const mine = calls.filter((c) => c.name === name);
    if (!check(name, mine.length > 0)) continue;
    for (const [prop, schema] of Object.entries(inputSchema.properties || {})) {
      const values = mine.filter((c) => Object.hasOwn(c.args, prop)).map((c) => c.args[prop]);
      if (!check(`${name}.${prop}`, values.length > 0)) continue;
      for (const branch of requiredBranches(schema)) check(`${name}.${prop}=${branch}`, values.includes(branch));
    }
  }
  failures.push(...Object.keys(skips).filter((id) => !used.has(id)).map((id) => `stale skip: ${id}`));
  return failures;
}

/** Schema-violating values for one property, as `[label, value]` pairs. */
function invalidValues(id, schema) {
  const out = [];
  if (schema.type === 'boolean') out.push(['wrong type', 'true']);
  else if (schema.type === 'string') {
    out.push(['wrong type', 5]);
    if (schema.minLength > 0) out.push(['too short', 'x'.repeat(schema.minLength - 1)]);
    if (schema.maxLength !== undefined) out.push(['too long', 'x'.repeat(schema.maxLength + 1)]);
  } else if (schema.type === 'array' && schema.items?.enum) {
    out.push(['wrong type', 'id'], ['invalid field', ['not-a-field']]);
    if (schema.minItems) out.push(['too short', []]);
    if (schema.maxItems) out.push(['too long', Array(schema.maxItems + 1).fill(schema.items.enum[0])]);
  } else if (schema.type === 'array' && schema.items?.type === 'string') {
    out.push(['wrong type', 'step'], ['wrong item type', [1]]);
    if (schema.maxItems) out.push(['too long', Array(schema.maxItems + 1).fill('step')]);
    if (schema.items.maxLength) out.push(['item too long', ['x'.repeat(schema.items.maxLength + 1)]]);
  } else if (schema.type === 'integer') {
    out.push(['wrong type', '5'], ['non-integer', 1.5]);
    if (schema.minimum !== undefined) out.push(['below minimum', schema.minimum - 1]);
    if (schema.maximum !== undefined) out.push(['above maximum', schema.maximum + 1]);
  } else {
    throw new Error(`${id}: no invalid probe for type "${schema.type}"`);
  }
  if (schema.enum) out.push(['invalid enum', schema.type === 'integer' ? Math.max(...schema.enum) + 1 : 'not-a-choice']);
  return out;
}

/**
 * Argument objects that violate a tool's `inputSchema`; the server must answer each with -32602.
 * @param {{ name: string, inputSchema: any }} tool
 * @param {Record<string, unknown>} [base] Valid arguments that each probe breaks in one way.
 * @returns {{ label: string, args: any }[]}
 */
export function invalidProbes({ name, inputSchema }, base = {}) {
  const probes = [
    { label: 'unknown property', args: { ...base, notAnOption: true } },
    // `JSON.parse` makes an own `__proto__` key; an object literal would set the prototype instead.
    { label: 'prototype key', args: { ...base, ...JSON.parse('{"__proto__":1}') } },
    { label: 'constructor key', args: { ...base, constructor: 1 } },
    { label: 'null arguments', args: null },
    { label: 'array arguments', args: [] },
  ];
  for (const [prop, schema] of Object.entries(inputSchema.properties || {})) {
    for (const [label, value] of invalidValues(`${name}.${prop}`, schema)) {
      probes.push({ label: `${prop}: ${label}`, args: { ...base, [prop]: value } });
    }
    probes.push({ label: `${prop}: null`, args: { ...base, [prop]: null } });
  }
  for (const prop of inputSchema.required || []) {
    const args = { ...base };
    delete args[prop];
    probes.push({ label: `${prop}: missing required`, args });
  }
  return probes;
}
