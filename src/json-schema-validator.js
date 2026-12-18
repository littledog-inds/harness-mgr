/**
 * Runtime JSON Schema validator for declarative contract schemas (`CLI_JSON_OUTPUT_SCHEMAS` and
 * `MCP_TOOL_OUTPUT_SCHEMAS`).
 *
 * Zero runtime dependencies; no I/O or stdout/stderr side effects on import.
 */

/**
 * @typedef {Object} JsonSchemaNode
 * @property {string | readonly string[]} [type]
 * @property {unknown} [const]
 * @property {readonly unknown[]} [enum]
 * @property {readonly string[]} [required]
 * @property {Readonly<Record<string, JsonSchemaNode>>} [properties]
 * @property {boolean | JsonSchemaNode} [additionalProperties]
 * @property {JsonSchemaNode} [items]
 * @property {number} [minimum]
 * @property {number} [maximum]
 * @property {number} [minLength]
 * @property {number} [maxLength]
 * @property {number} [minItems]
 * @property {number} [maxItems]
 * @property {readonly JsonSchemaNode[]} [oneOf]
 * @property {readonly JsonSchemaNode[]} [anyOf]
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
function runtimeJsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * @param {unknown} value
 * @param {string} expected
 * @returns {boolean}
 */
function matchesSingleJsonType(value, expected) {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expected;
}

/**
 * Structural JSON equality for `const` and `enum` matching (order-insensitive object keys).
 *
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function jsonValuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonValuesEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  const recA = /** @type {Record<string, unknown>} */ (a);
  const recB = /** @type {Record<string, unknown>} */ (b);
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(recB, k) && jsonValuesEqual(recA[k], recB[k]));
}

/**
 * Validate a JSON value against a declarative contract JSON Schema node.
 *
 * @param {unknown} value
 * @param {JsonSchemaNode} schema
 * @param {string} [fieldPath]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateValueAgainstJsonSchema(value, schema, fieldPath = '$') {
  /** @type {string[]} */
  const errors = [];
  if (!schema || typeof schema !== 'object') return { ok: true, errors };

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matchedCount = 0;
    for (const branch of schema.oneOf) {
      if (validateValueAgainstJsonSchema(value, branch, fieldPath).ok) matchedCount++;
    }
    if (matchedCount !== 1) {
      errors.push(
        matchedCount === 0
          ? `${fieldPath}: does not match any allowed oneOf schema variant`
          : `${fieldPath}: matched ${matchedCount} oneOf schema variants (expected exactly 1)`
      );
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((branch) => validateValueAgainstJsonSchema(value, branch, fieldPath).ok);
    if (!matched) {
      errors.push(`${fieldPath}: does not match any allowed anyOf schema variant`);
    }
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some((t) => matchesSingleJsonType(value, t))) {
      errors.push(`${fieldPath}: expected ${allowed.join('|')}, got ${runtimeJsonType(value)}`);
      return { ok: false, errors };
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const') && !jsonValuesEqual(value, schema.const)) {
    errors.push(`${fieldPath}: expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((allowed) => jsonValuesEqual(value, allowed))) {
    errors.push(`${fieldPath}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (typeof value === 'string') {
    const cpLen = Array.from(value).length;
    if (typeof schema.minLength === 'number' && cpLen < schema.minLength) {
      errors.push(`${fieldPath}: string length ${cpLen} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && cpLen > schema.maxLength) {
      errors.push(`${fieldPath}: string length ${cpLen} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${fieldPath}: number ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${fieldPath}: number ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${fieldPath}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${fieldPath}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemRes = validateValueAgainstJsonSchema(value[i], schema.items, `${fieldPath}[${i}]`);
        if (!itemRes.ok) {
          errors.push(...itemRes.errors);
          break;
        }
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const rec = /** @type {Record<string, unknown>} */ (value);
    const props = schema.properties || {};
    for (const reqKey of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(rec, reqKey) || rec[reqKey] === undefined) {
        errors.push(`${fieldPath}: missing required property "${reqKey}"`);
      }
    }
    for (const [propName, propSchema] of Object.entries(props)) {
      if (!Object.prototype.hasOwnProperty.call(rec, propName) || rec[propName] === undefined) continue;
      const childRes = validateValueAgainstJsonSchema(rec[propName], propSchema, `${fieldPath}.${propName}`);
      if (!childRes.ok) errors.push(...childRes.errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(rec)) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) {
          errors.push(`${fieldPath}: unexpected property "${key}"`);
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === 'object' &&
      !Array.isArray(schema.additionalProperties)
    ) {
      for (const key of Object.keys(rec)) {
        if (Object.prototype.hasOwnProperty.call(props, key)) continue;
        const childRes = validateValueAgainstJsonSchema(rec[key], schema.additionalProperties, `${fieldPath}.${key}`);
        if (!childRes.ok) errors.push(...childRes.errors);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
