/**
 * Cross-release contract baseline extraction and semver compatibility checking (Issue #653).
 *
 * Freezes and compares three public contract surfaces against committed previous-minor/major
 * snapshots:
 *   1. CLI `--json` schemas (`src/json-contracts.js` + `src/cli-json-schemas.js`)
 *   2. MCP tool input/output schemas (`src/mcp-server.js` + `src/mcp-server-tools.js`)
 *   3. Programmatic ESM API exports (`package.json#exports`, `src/api.js`, `src/json-contracts.js`)
 *
 * Within a major version, backwards-incompatible removals, renames, and incompatible type/bound
 * changes fail CI, while additive changes (new commands, variants, tools, exports, optional inputs,
 * or output fields) are allowed.
 *
 * Zero runtime dependencies; Node >= 20 ESM.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SNAPSHOT_SCHEMA_VERSION = 1;
const SEMVER_CORE_PART = '(?:0|[1-9]\\d*)';
const SEMVER_PRE_ID = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_BUILD_ID = '[0-9A-Za-z-]+';
const SEMVER_BODY = `(${SEMVER_CORE_PART})\\.(${SEMVER_CORE_PART})\\.(${SEMVER_CORE_PART})(?:-(${SEMVER_PRE_ID}(?:\\.${SEMVER_PRE_ID})*))?(?:\\+(${SEMVER_BUILD_ID}(?:\\.${SEMVER_BUILD_ID})*))?`;
const SEMVER_RE = new RegExp(`^${SEMVER_BODY}$`);
const SNAPSHOT_FILE_RE = new RegExp(`^v(${SEMVER_CORE_PART}\\.${SEMVER_CORE_PART}\\.${SEMVER_CORE_PART}(?:-${SEMVER_PRE_ID}(?:\\.${SEMVER_PRE_ID})*)?(?:\\+${SEMVER_BUILD_ID}(?:\\.${SEMVER_BUILD_ID})*)?)\\.json$`);

/**
 * @typedef {{ major: number, minor: number, patch: number, prerelease: string | null, raw: string }} ParsedSemver
 * @typedef {{ surface: 'cliJson' | 'mcpTools' | 'esmApi' | 'baseline', path: string, reason: string }} BreakingFinding
 * @typedef {{ surface: 'cliJson' | 'mcpTools' | 'esmApi', path: string, detail: string }} AdditiveFinding
 * @typedef {Record<string, any>} TypeNode
 */

/**
 * Parse a strict semver string (`X.Y.Z[-pre][+build]`).
 *
 * @param {unknown} raw
 * @returns {ParsedSemver | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ?? null,
    raw: trimmed,
  };
}

const NUMERIC_PRERELEASE_RE = /^\d+$/;

/**
 * Compare two SemVer 2.0.0 prerelease strings (dot-separated identifiers; numeric compared numerically).
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function comparePrerelease(a, b) {
  const partsA = a.split('.');
  const partsB = b.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    if (i >= partsA.length) return -1;
    if (i >= partsB.length) return 1;
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === pb) continue;
    const numA = NUMERIC_PRERELEASE_RE.test(pa);
    const numB = NUMERIC_PRERELEASE_RE.test(pb);
    if (numA && numB) {
      const na = BigInt(pa);
      const nb = BigInt(pb);
      return na < nb ? -1 : 1;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return pa < pb ? -1 : 1;
  }
  return 0;
}

/**
 * Compare two parsed semver objects (`-1 | 0 | 1`) using SemVer 2.0.0 precedence.
 *
 * @param {ParsedSemver} a
 * @param {ParsedSemver} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

/**
 * Recursively sort object keys so snapshots serialize identically across platforms,
 * while preserving key order inside `packageExports` condition maps where Node.js
 * export resolution is insertion-order sensitive.
 *
 * @param {unknown} value
 * @param {boolean} [preserveOrder]
 * @returns {any}
 */
export function canonicalizeJson(value, preserveOrder = false) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeJson(item, preserveOrder));
  /** @type {Record<string, any>} */
  const out = {};
  const keys = preserveOrder ? Object.keys(value) : Object.keys(value).sort();
  for (const key of keys) {
    const child = /** @type {Record<string, unknown>} */ (value)[key];
    if (child === undefined) continue;
    if (key === 'packageExports' && isPlainObject(child)) {
      /** @type {Record<string, any>} */
      const orderedExports = {};
      for (const subpath of Object.keys(child).sort()) {
        orderedExports[subpath] = canonicalizeJson(child[subpath], true);
      }
      out[key] = orderedExports;
    } else {
      out[key] = canonicalizeJson(child, preserveOrder);
    }
  }
  return out;
}

/**
 * Serialize a snapshot object as canonical deterministic LF JSON.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stringifyCanonicalJson(value) {
  return `${JSON.stringify(canonicalizeJson(value), null, 2)}\n`;
}

// ── JSDoc & TypeScript-subset type expression parser ────────────────────────

/**
 * Strip `/* ... *\/` and `// ...` comments inside a type expression cleanly.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripTypeComments(raw) {
  let out = '';
  let i = 0;
  /** @type {string | null} */
  let quote = null;
  while (i < raw.length) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        out += raw[++i];
      } else if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      i = end < 0 ? raw.length : end + 2;
      out += ' ';
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      const end = raw.indexOf('\n', i + 2);
      i = end < 0 ? raw.length : end;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Split a type string on a single-char delimiter at nesting depth 0.
 *
 * @param {string} text
 * @param {string} sep
 * @returns {string[]}
 */
function splitTopLevel(text, sep) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let start = 0;
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '{' || ch === '<' || ch === '(' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === '>' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && ch === sep) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Return true if `text` is wrapped in a single matching pair of `open`/`close` delimiters.
 *
 * @param {string} text
 * @param {string} open
 * @param {string} close
 * @returns {boolean}
 */
function isWrappedByPair(text, open, close) {
  if (!text.startsWith(open) || !text.endsWith(close)) return false;
  let depth = 0;
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

/**
 * Split object-literal type members separated by `,` or `;` at depth 0.
 *
 * @param {string} body
 * @returns {string[]}
 */
function splitObjectMembers(body) {
  /** @type {string[]} */
  const entries = [];
  let depth = 0;
  let start = 0;
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '{' || ch === '<' || ch === '(' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === '>' || ch === ')' || ch === ']') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && (ch === ',' || ch === ';')) {
      const part = body.slice(start, i).trim();
      if (part) entries.push(part);
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

const PRIMITIVE_TYPES = new Set([
  'string',
  'number',
  'boolean',
  'null',
  'undefined',
  'unknown',
  'any',
  'void',
  'never',
  'bigint',
  'symbol',
  'object',
  'Function',
]);

/**
 * Parse a JSDoc / TypeScript-subset type expression into a normalized AST node.
 *
 * @param {string} raw
 * @returns {TypeNode}
 */
export function parseTypeExpr(raw) {
  let text = stripTypeComments(String(raw || ''))
    .replace(/import\(['"][^'"]+['"]\)\./g, '')
    .trim();

  if (!text) return { kind: 'primitive', name: 'unknown' };

  while (isWrappedByPair(text, '(', ')')) {
    text = text.slice(1, -1).trim();
  }

  // Union (`A | B`) has lower precedence than intersection (`A & B`).
  const unionParts = splitTopLevel(text, '|').map((p) => p.trim()).filter(Boolean);
  if (unionParts.length > 1) {
    /** @type {TypeNode[]} */
    const flat = [];
    for (const part of unionParts) {
      const parsed = parseTypeExpr(part);
      if (parsed.kind === 'union' && Array.isArray(parsed.members)) {
        flat.push(...parsed.members);
      } else {
        flat.push(parsed);
      }
    }
    const dedup = new Map();
    for (const member of flat) dedup.set(canonicalTypeKey(member), member);
    const members = [...dedup.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, node]) => node);
    return members.length === 1 ? members[0] : { kind: 'union', members };
  }

  // Intersection (`A & B`)
  const interParts = splitTopLevel(text, '&').map((p) => p.trim()).filter(Boolean);
  if (interParts.length > 1) {
    /** @type {TypeNode[]} */
    const flat = [];
    for (const part of interParts) {
      const parsed = parseTypeExpr(part);
      if (parsed.kind === 'intersection' && Array.isArray(parsed.members)) {
        flat.push(...parsed.members);
      } else {
        flat.push(parsed);
      }
    }
    const dedup = new Map();
    for (const member of flat) dedup.set(canonicalTypeKey(member), member);
    const members = [...dedup.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, node]) => node);
    return members.length === 1 ? members[0] : { kind: 'intersection', members };
  }

  // `readonly T[]`
  if (text.startsWith('readonly ')) {
    const inner = text.slice('readonly '.length).trim();
    if (inner.endsWith('[]')) {
      return { kind: 'array', readonly: true, element: parseTypeExpr(inner.slice(0, -2)) };
    }
    return parseTypeExpr(inner);
  }

  // Postfix array `T[]`
  if (text.endsWith('[]')) {
    return { kind: 'array', readonly: false, element: parseTypeExpr(text.slice(0, -2)) };
  }

  // Object literal `{ a: string, b?: number }`
  if (isWrappedByPair(text, '{', '}')) {
    const body = text.slice(1, -1).trim();
    /** @type {Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }>} */
    const props = {};
    for (const entry of splitObjectMembers(body)) {
      const colonIdx = findTopLevelChar(entry, ':');
      if (colonIdx < 0) continue;
      let keyPart = entry.slice(0, colonIdx).trim();
      const valPart = entry.slice(colonIdx + 1).trim();
      let isReadonly = false;
      if (keyPart.startsWith('readonly ')) {
        isReadonly = true;
        keyPart = keyPart.slice('readonly '.length).trim();
      }
      let optional = false;
      if (keyPart.endsWith('?')) {
        optional = true;
        keyPart = keyPart.slice(0, -1).trim();
      }
      if ((keyPart.startsWith('\'') && keyPart.endsWith('\'')) || (keyPart.startsWith('"') && keyPart.endsWith('"'))) {
        keyPart = keyPart.slice(1, -1);
      }
      if (!keyPart || keyPart === '__proto__' || keyPart === 'constructor' || keyPart === 'prototype') continue;
      props[keyPart] = {
        optional,
        ...(isReadonly ? { readonly: true } : {}),
        type: parseTypeExpr(valPart),
      };
    }
    return { kind: 'object', properties: canonicalizeJson(props) };
  }

  // String literal `'foo'` or `"foo"`
  if ((text.startsWith('\'') && text.endsWith('\'')) || (text.startsWith('"') && text.endsWith('"'))) {
    return { kind: 'literal', value: text.slice(1, -1) };
  }
  if (text === 'true' || text === 'false') {
    return { kind: 'literal', value: text === 'true' };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    return { kind: 'literal', value: Number(text) };
  }

  // Generic application `Name<Arg1, Arg2>`
  const ltIdx = text.indexOf('<');
  if (ltIdx > 0 && text.endsWith('>') && isWrappedByPair(text.slice(ltIdx), '<', '>')) {
    const name = text.slice(0, ltIdx).trim();
    const argsStr = text.slice(ltIdx + 1, -1).trim();
    const args = splitTopLevel(argsStr, ',').map((a) => parseTypeExpr(a.trim()));
    if (name === 'Array' && args.length === 1) {
      return { kind: 'array', readonly: false, element: args[0] };
    }
    if (name === 'ReadonlyArray' && args.length === 1) {
      return { kind: 'array', readonly: true, element: args[0] };
    }
    if (name === 'Readonly' && args.length === 1) {
      const inner = args[0];
      if (inner.kind === 'array') {
        return { ...inner, readonly: true };
      }
      if (inner.kind === 'object') {
        /** @type {Record<string, any>} */
        const roProps = {};
        for (const [k, v] of Object.entries(inner.properties || {})) {
          roProps[k] = { ...v, readonly: true };
        }
        return { kind: 'object', properties: canonicalizeJson(roProps) };
      }
      return { kind: 'generic', name: 'Readonly', args };
    }
    return { kind: 'generic', name, args };
  }

  if (PRIMITIVE_TYPES.has(text)) {
    return { kind: 'primitive', name: text };
  }

  return { kind: 'ref', name: text };
}

/**
 * Find the first occurrence of `target` at nesting depth 0.
 *
 * @param {string} text
 * @param {string} target
 * @returns {number}
 */
function findTopLevelChar(text, target) {
  let depth = 0;
  /** @type {string | null} */
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\'' || ch === '"') quote = ch;
    else if (ch === '{' || ch === '<' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === '>' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === target) return i;
  }
  return -1;
}

/**
 * Deterministic canonical string serialization of a TypeNode (lossless round-trip with `parseTypeExpr`).
 *
 * @param {TypeNode} node
 * @returns {string}
 */
export function formatCanonicalType(node) {
  if (!node || typeof node !== 'object') return 'unknown';
  if (node.kind === 'primitive' || node.kind === 'ref') return String(node.name);
  if (node.kind === 'literal') return JSON.stringify(node.value);
  if (node.kind === 'array') {
    const inner = formatCanonicalType(node.element);
    const arrStr =
      node.element?.kind === 'union' || node.element?.kind === 'intersection' ? `(${inner})[]` : `${inner}[]`;
    return node.readonly ? `readonly ${arrStr}` : arrStr;
  }
  if (node.kind === 'generic') {
    return `${node.name}<${(node.args || []).map((a) => formatCanonicalType(a)).join(', ')}>`;
  }
  if (node.kind === 'object') {
    const props = node.properties || {};
    const keys = Object.keys(props).sort();
    if (keys.length === 0) return '{}';
    return `{ ${keys
      .map((k) => `${props[k].readonly ? 'readonly ' : ''}${k}${props[k].optional ? '?' : ''}: ${formatCanonicalType(props[k].type)}`)
      .join('; ')} }`;
  }
  if (node.kind === 'intersection') {
    return (node.members || [])
      .map((m) => (m.kind === 'union' ? `(${formatCanonicalType(m)})` : formatCanonicalType(m)))
      .join(' & ');
  }
  if (node.kind === 'union') {
    return (node.members || []).map((m) => formatCanonicalType(m)).join(' | ');
  }
  return 'unknown';
}

/**
 * Deterministic string key for a parsed TypeNode.
 *
 * @param {TypeNode} node
 * @returns {string}
 */
export function canonicalTypeKey(node) {
  return JSON.stringify(canonicalizeJson(node));
}

// ── JSDoc extraction from ESM modules ───────────────────────────────────────

/**
 * Parse a JSDoc comment block into its `@tag` entries.
 *
 * @param {string} block
 * @returns {Array<{ tag: string, type: string, rest: string }>}
 */
function parseJsDocTags(block) {
  if (!block) return [];
  const lines = block
    .replace(/^\/\*\*|\*\/$/g, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\* ?/, '').trimEnd());
  const first = lines.findIndex((l) => l.startsWith('@'));
  if (first < 0) return [];
  const chunks = lines.slice(first).join('\n').split(/\n(?=@)/);
  return chunks.map((chunk) => {
    const tagMatch = /^@(\w+)/.exec(chunk);
    const tag = tagMatch ? tagMatch[1] : '';
    const open = chunk.indexOf('{');
    if (open < 0) return { tag, type: '', rest: chunk.slice(tag.length + 1).trim() };
    let depth = 0;
    let end = open;
    for (; end < chunk.length; end++) {
      if (chunk[end] === '{') depth++;
      else if (chunk[end] === '}' && --depth === 0) break;
    }
    return {
      tag,
      type: chunk.slice(open + 1, end).trim(),
      rest: chunk.slice(end + 1).trim(),
    };
  });
}

/**
 * Parse `export [async] function name(params)` and `export const name` declarations
 * along with their preceding JSDoc blocks from an ESM source string.
 *
 * @param {string} source
 * @returns {{ declarations: Record<string, any>, reexports: string[] }}
 */
export function parseModuleExportMetadata(source) {
  const normalized = String(source || '').replace(/\r\n/g, '\n');
  const declRe = /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n)?^export (?:(async )?function (\w+)\(([^)]*)\)|const (\w+)\b)/gm;
  /** @type {Record<string, any>} */
  const declarations = {};
  for (const match of normalized.matchAll(declRe)) {
    const jsdoc = (match[1] || '').trim();
    const isAsync = Boolean(match[2]);
    const fnName = match[3];
    const rawParams = match[4] ?? '';
    const constName = match[5];
    const tags = parseJsDocTags(jsdoc);

    if (fnName) {
      const paramTags = tags.filter((t) => t.tag === 'param');
      const returnTag = tags.find((t) => t.tag === 'returns' || t.tag === 'return');
      const sourceParams = rawParams
        ? splitTopLevel(rawParams, ',').map((p) => p.trim()).filter(Boolean)
        : [];
      const params = sourceParams.map((srcParam, idx) => {
        const hasDefault = srcParam.includes('=');
        const cleanName = srcParam.split('=')[0].replace(/^\.\.\./, '').trim();
        const tag = paramTags[idx];
        const tagRest = tag?.rest || '';
        const tagToken = tagRest.split(/\s+/)[0] || '';
        const optionalByTag = tagToken.startsWith('[') && tagToken.endsWith(']');
        return {
          name: cleanName,
          optional: hasDefault || optionalByTag,
          type: tag?.type ? parseTypeExpr(tag.type) : { kind: 'primitive', name: 'unknown' },
        };
      });
      const requiredParams = params.filter((p) => !p.optional).length;
      declarations[fnName] = {
        kind: 'function',
        async: isAsync,
        requiredParams,
        params,
        returns: returnTag?.type ? parseTypeExpr(returnTag.type) : { kind: 'primitive', name: 'unknown' },
      };
    } else if (constName) {
      const typeTag = tags.find((t) => t.tag === 'type');
      declarations[constName] = {
        kind: 'const',
        type: typeTag?.type ? parseTypeExpr(typeTag.type) : null,
      };
    }
  }

  /** @type {string[]} */
  const reexports = [];
  for (const match of normalized.matchAll(/^export \{([^}]*)\}/gm)) {
    for (const part of match[1].split(',')) {
      const name = part.trim();
      if (name) reexports.push(name);
    }
  }
  return { declarations, reexports };
}

/**
 * Parse all JSDoc `@typedef` blocks in `src/types.js` into canonical type definitions.
 *
 * @param {string} source
 * @returns {Record<string, { type: TypeNode, template: string[] }>}
 */
export function parseTypedefCatalog(source) {
  const normalized = String(source || '').replace(/\r\n/g, '\n');
  /** @type {Record<string, { type: TypeNode, template: string[] }>} */
  const catalog = {};
  const blockRe = /\/\*\*(?:(?!\*\/)[\s\S])*\*\//g;
  for (const match of normalized.matchAll(blockRe)) {
    const tags = parseJsDocTags(match[0]);
    const typedefTag = tags.find((t) => t.tag === 'typedef');
    if (!typedefTag) continue;
    const name = typedefTag.rest.split(/\s+/)[0]?.trim();
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    const template = tags
      .filter((t) => t.tag === 'template')
      .flatMap((t) => t.rest.split(',').map((s) => s.trim()).filter(Boolean));
    const propTags = tags.filter((t) => t.tag === 'property' || t.tag === 'prop');
    if ((typedefTag.type === 'Object' || typedefTag.type === 'object') && propTags.length > 0) {
      /** @type {Record<string, { optional: boolean, type: TypeNode }>} */
      const properties = {};
      for (const pt of propTags) {
        const rawName = pt.rest.split(/\s+/)[0] || '';
        const optional = rawName.startsWith('[') && rawName.endsWith(']');
        const cleanName = (optional ? rawName.slice(1, -1) : rawName).split('=')[0].trim();
        if (!cleanName || cleanName.includes('.') || cleanName === '__proto__' || cleanName === 'constructor' || cleanName === 'prototype') {
          continue;
        }
        properties[cleanName] = {
          optional,
          type: pt.type ? parseTypeExpr(pt.type) : { kind: 'primitive', name: 'unknown' },
        };
      }
      catalog[name] = { type: { kind: 'object', properties: canonicalizeJson(properties) }, template };
    } else {
      catalog[name] = { type: parseTypeExpr(typedefTag.type), template };
    }
  }
  return catalog;
}

/**
 * Collect all named `ref` and `generic` type names appearing inside a TypeNode.
 *
 * @param {TypeNode} node
 * @param {Set<string>} out
 */
function collectReferencedTypeNames(node, out) {
  if (!node || typeof node !== 'object') return;
  if (node.kind === 'ref' && typeof node.name === 'string') {
    out.add(node.name);
  } else if (node.kind === 'generic') {
    if (typeof node.name === 'string') out.add(node.name);
    for (const arg of node.args || []) collectReferencedTypeNames(arg, out);
  } else if (node.kind === 'array') {
    collectReferencedTypeNames(node.element, out);
  } else if (node.kind === 'union' || node.kind === 'intersection') {
    for (const member of node.members || []) collectReferencedTypeNames(member, out);
  } else if (node.kind === 'object') {
    for (const prop of Object.values(node.properties || {})) {
      collectReferencedTypeNames(prop?.type, out);
    }
  }
}

/**
 * Return true when `value` is a non-null plain object (not an array).
 *
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate and normalize a Node.js `package.json#exports` target string (must start with `./`)
 * into a canonical POSIX relative path `src/...`. Returns `null` on invalid targets (e.g. bare
 * `src/api.js` which Node rejects with `ERR_INVALID_PACKAGE_TARGET`).
 *
 * @param {unknown} rawTarget
 * @returns {string | null}
 */
function normalizePackageExportTarget(rawTarget) {
  if (typeof rawTarget !== 'string') return null;
  if (!rawTarget.startsWith('./') || rawTarget.includes('\\') || rawTarget.includes('\0')) return null;
  const rel = rawTarget.slice(2);
  if (!rel || rel.startsWith('/')) return null;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return rel;
}

const NODE_ESM_CONDITIONS = new Set(['node', 'import', 'default']);

/**
 * Internal Node.js conditional-exports matcher distinguishing an explicit block (`null` or
 * invalid target under a matched condition: `{ matched: true, target: null }`) from an
 * unmatched condition (`{ matched: false, target: null }`).
 *
 * @param {unknown} entry
 * @returns {{ matched: boolean, target: string | null }}
 */
function resolveExportEntryCondition(entry) {
  if (entry === null) return { matched: true, target: null };
  if (typeof entry === 'string') return { matched: true, target: normalizePackageExportTarget(entry) };
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const res = resolveExportEntryCondition(item);
      if (res.target) return res;
    }
    return { matched: entry.length > 0, target: null };
  }
  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      if (!NODE_ESM_CONDITIONS.has(key)) continue;
      const res = resolveExportEntryCondition(entry[key]);
      if (res.matched) return res;
    }
  }
  return { matched: false, target: null };
}

/**
 * Extract the runtime ESM module target using Node.js conditional-exports resolution order
 * (first matching condition in insertion order from `node` | `import` | `default`).
 * An explicit `null` target or invalid non-`./` target under a matched condition halts
 * resolution and returns `null`.
 *
 * @param {unknown} entry
 * @returns {string | null}
 */
export function resolveExportEntryTarget(entry) {
  return resolveExportEntryCondition(entry).target;
}

/**
 * Internal TypeScript conditional-exports matcher respecting condition insertion order and
 * explicit `null` blocks.
 *
 * @param {unknown} entry
 * @returns {{ matched: boolean, target: string | null }}
 */
function resolveExportTypesCondition(entry) {
  if (entry === null) return { matched: true, target: null };
  if (typeof entry === 'string') {
    const normalized = normalizePackageExportTarget(entry);
    return {
      matched: true,
      target: normalized && /\.d\.[cm]?ts$/i.test(normalized) ? normalized : null,
    };
  }
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const res = resolveExportTypesCondition(item);
      if (res.target) return res;
    }
    return { matched: entry.length > 0, target: null };
  }
  if (isPlainObject(entry)) {
    for (const key of Object.keys(entry)) {
      const val = entry[key];
      if (key === 'types') {
        if (val === null) return { matched: true, target: null };
        if (typeof val === 'string') return { matched: true, target: normalizePackageExportTarget(val) };
        const nested = resolveExportTypesCondition(val);
        if (nested.matched) return nested;
        continue;
      }
      if (NODE_ESM_CONDITIONS.has(key)) {
        // First applicable runtime condition wins in TypeScript module resolution:
        // explicit `null` or direct string target halts lookup; nested object recurses.
        if (val === null) return { matched: true, target: null };
        if (typeof val === 'string') {
          const normalized = normalizePackageExportTarget(val);
          return {
            matched: true,
            target: normalized && /\.d\.[cm]?ts$/i.test(normalized) ? normalized : null,
          };
        }
        const nested = resolveExportTypesCondition(val);
        if (nested.matched) return nested;
      }
    }
  }
  return { matched: false, target: null };
}

/**
 * Extract the TypeScript declaration target (`types` condition) from a `package.json#exports[subpath]`
 * entry respecting condition insertion order and explicit `null` blocks.
 *
 * @param {unknown} entry
 * @returns {string | null}
 */
export function resolveExportTypesTarget(entry) {
  return resolveExportTypesCondition(entry).target;
}

/**
 * Extract sorted exported symbol names declared in a `.d.ts` file.
 *
 * @param {string} source
 * @returns {string[]}
 */
function parseDtsExportedSymbols(source) {
  const normalized = String(source || '').replace(/\r\n/g, '\n');
  /** @type {Set<string>} */
  const symbols = new Set();
  for (const m of normalized.matchAll(/^export\s+(?:declare\s+)?(?:function|const|let|var|class|enum)\s+(\w+)\b/gm)) {
    symbols.add(m[1]);
  }
  for (const m of normalized.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = /\bas\s+(\w+)$/.exec(trimmed);
      const name = asMatch ? asMatch[1] : trimmed.split(/\s+/)[0];
      if (name && /^\w+$/.test(name)) symbols.add(name);
    }
  }
  return [...symbols].sort();
}

/**
 * Convert either a parsed TypeNode or an already-formatted type string to a canonical type string.
 *
 * @param {TypeNode | string | null | undefined} value
 * @returns {string}
 */
function toCanonicalTypeString(value) {
  if (typeof value === 'string') return formatCanonicalType(parseTypeExpr(value));
  if (value && typeof value === 'object') return formatCanonicalType(value);
  return 'unknown';
}

/**
 * Resolve the transitive closure of `src/types.js` typedefs referenced by public API modules,
 * recording EVERY usage role (`['input']`, `['output']`, or `['input', 'output']`) so typedefs
 * used in both input and output positions are checked in both directions.
 *
 * @param {Record<string, Record<string, any>>} modules
 * @param {Record<string, { type: TypeNode, template: string[] }>} catalog
 * @returns {Record<string, { roles: Array<'input' | 'output'>, template?: string[], type: string }>}
 */
function extractReferencedTypedefs(modules, catalog) {
  /** @type {Set<string>} */
  const inputRoots = new Set();
  /** @type {Set<string>} */
  const outputRoots = new Set();

  for (const syms of Object.values(modules)) {
    for (const sym of Object.values(syms)) {
      if (sym.kind === 'function') {
        for (const p of sym.params || []) {
          collectReferencedTypeNames(typeof p.type === 'string' ? parseTypeExpr(p.type) : p.type, inputRoots);
        }
        if (sym.returns) {
          collectReferencedTypeNames(typeof sym.returns === 'string' ? parseTypeExpr(sym.returns) : sym.returns, outputRoots);
        }
      } else if (sym.type) {
        collectReferencedTypeNames(typeof sym.type === 'string' ? parseTypeExpr(sym.type) : sym.type, outputRoots);
      }
    }
  }

  /** @param {Set<string>} seeds */
  const close = (seeds) => {
    /** @type {Set<string>} */
    const visited = new Set();
    const queue = [...seeds];
    while (queue.length > 0) {
      const name = queue.shift();
      if (!name || visited.has(name) || !Object.prototype.hasOwnProperty.call(catalog, name)) continue;
      visited.add(name);
      /** @type {Set<string>} */
      const deps = new Set();
      collectReferencedTypeNames(catalog[name].type, deps);
      for (const dep of deps) {
        if (!visited.has(dep) && Object.prototype.hasOwnProperty.call(catalog, dep)) {
          queue.push(dep);
        }
      }
    }
    return visited;
  };

  const outputReachable = close(outputRoots);
  const inputReachable = close(inputRoots);
  const allNames = [...new Set([...outputReachable, ...inputReachable])].sort();

  /** @type {Record<string, { roles: Array<'input' | 'output'>, template?: string[], type: string }>} */
  const typedefs = {};
  for (const name of allNames) {
    const def = catalog[name];
    /** @type {Array<'input' | 'output'>} */
    const roles = [];
    if (inputReachable.has(name)) roles.push('input');
    if (outputReachable.has(name)) roles.push('output');
    /** @type {{ roles: Array<'input' | 'output'>, template?: string[], type: string }} */
    const entry = {
      roles,
      type: formatCanonicalType(def.type),
    };
    if (def.template.length > 0) entry.template = [...def.template];
    typedefs[name] = entry;
  }
  return typedefs;
}

/**
 * Extract runtime + JSDoc contract metadata for one ESM entrypoint module.
 *
 * @param {string} absPath
 * @param {Record<string, Record<string, any>>} [reexportSources]
 * @returns {Promise<Record<string, any>>}
 */
async function extractModuleContract(absPath, reexportSources = {}) {
  const source = fs.readFileSync(absPath, 'utf8');
  const mod = await import(`${pathToFileURL(absPath).href}?contracts=${Date.now()}`);
  const { declarations } = parseModuleExportMetadata(source);

  /** @type {Record<string, any>} */
  const symbols = {};
  for (const name of Object.keys(mod).sort()) {
    const val = mod[name];
    const decl = declarations[name] || reexportSources[name] || null;
    if (typeof val === 'function') {
      const isAsync = val.constructor?.name === 'AsyncFunction';
      if (decl && decl.kind === 'function') {
        symbols[name] = {
          kind: 'function',
          async: isAsync || Boolean(decl.async),
          requiredParams: decl.requiredParams,
          params: decl.params.map((p) => ({
            name: p.name,
            optional: p.optional,
            type: toCanonicalTypeString(p.type),
          })),
          returns: toCanonicalTypeString(decl.returns),
        };
      } else {
        symbols[name] = {
          kind: 'function',
          async: isAsync,
          requiredParams: val.length,
          params: Array.from({ length: val.length }, (_, idx) => ({
            name: `arg${idx}`,
            optional: false,
            type: 'unknown',
          })),
          returns: 'unknown',
        };
      }
    } else {
      const valueType = val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val;
      /** @type {Record<string, any>} */
      const entry = { kind: 'const', valueType };
      if (valueType === 'number' || valueType === 'string' || valueType === 'boolean') {
        entry.literalValue = val;
      }
      if (decl?.type) entry.type = toCanonicalTypeString(decl.type);
      symbols[name] = entry;
    }
  }
  return symbols;
}

/**
 * Strip human-only prose fields (`description`, `title`) from a JSON Schema node
 * so documentation edits never trigger false-positive contract breaks.
 *
 * @param {unknown} schema
 * @returns {any}
 */
export function stripSchemaProse(schema) {
  if (schema === null || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((item) => stripSchemaProse(item));
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of Object.keys(schema).sort()) {
    if (key === 'description' || key === 'title') continue;
    const val = /** @type {Record<string, unknown>} */ (schema)[key];
    if (key === 'const' || key === 'enum') {
      // Preserve literal JSON values intact so keys like `title`/`description` inside data values are never stripped.
      out[key] = canonicalizeJson(val);
    } else if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      /** @type {Record<string, any>} */
      const props = {};
      for (const propName of Object.keys(val).sort()) {
        props[propName] = stripSchemaProse(/** @type {Record<string, unknown>} */ (val)[propName]);
      }
      out.properties = props;
    } else {
      out[key] = stripSchemaProse(val);
    }
  }
  return out;
}

/**
 * Import an optional ESM module (returns `null` only if the module file does not exist).
 *
 * @param {string} absPath
 * @param {string} cacheBust
 * @returns {Promise<Record<string, any> | null>}
 */
async function importOptionalModule(absPath, cacheBust) {
  try {
    return await import(pathToFileURL(absPath).href + cacheBust);
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {any} */ (err).code === 'ERR_MODULE_NOT_FOUND') {
      return null;
    }
    throw err;
  }
}

/**
 * Build a live contract snapshot from the repository at `repoRoot`.
 *
 * @param {{ repoRoot: string, versionOverride?: string }} opts
 * @returns {Promise<Record<string, any>>}
 */
export async function buildContractSnapshot({ repoRoot, versionOverride }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const version = versionOverride || pkg.version;
  const semver = parseSemver(version);
  if (!semver) {
    throw new Error(`Invalid semver version "${version}"`);
  }

  const cacheBust = `?contracts=${Date.now()}`;
  const [jsonContractsMod, cliSchemasMod, mcpServerMod, mcpToolsMod, mcpSessionMod] = await Promise.all([
    import(pathToFileURL(path.join(repoRoot, 'src', 'json-contracts.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'cli-json-schemas.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'mcp-server.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'mcp-server-tools.js')).href + cacheBust),
    importOptionalModule(path.join(repoRoot, 'src', 'mcp-server-session.js'), cacheBust),
  ]);

  // 1. CLI --json contracts (only freeze versioned variants declared in CLI_JSON_CONTRACTS;
  // explicitly unversioned variants like `config.set` stay excluded from cross-release enforcement)
  const unversionedMap = cliSchemasMod.UNVERSIONED_CLI_VARIANTS || {};
  /** @type {Record<string, any>} */
  const cliCommands = {};
  for (const cmdName of Object.keys(jsonContractsMod.CLI_JSON_CONTRACTS).sort()) {
    const meta = jsonContractsMod.CLI_JSON_CONTRACTS[cmdName];
    const schemaVariants = cliSchemasMod.CLI_JSON_OUTPUT_SCHEMAS[cmdName]?.variants || {};
    const excludedVariants = new Set(Array.isArray(unversionedMap[cmdName]) ? unversionedMap[cmdName] : []);
    /** @type {Record<string, any>} */
    const variantSchemas = {};
    for (const variantName of meta.variants || []) {
      if (excludedVariants.has(variantName)) continue;
      if (Object.prototype.hasOwnProperty.call(schemaVariants, variantName)) {
        variantSchemas[variantName] = stripSchemaProse(schemaVariants[variantName]);
      }
    }
    cliCommands[cmdName] = {
      aliases: [...(meta.aliases || [])].sort(),
      schemaVersion: meta.schemaVersion,
      rootType: meta.rootType,
      versionedField: Boolean(meta.versionedField),
      variants: variantSchemas,
    };
  }

  // 2. MCP tool input + output schemas
  const writeNames = new Set(mcpToolsMod.MCP_WRITE_TOOL_NAMES || []);
  const sessionNames = new Set(mcpSessionMod?.MCP_SESSION_TOOL_NAMES || []);
  const allMcpDefs = [
    ...(mcpServerMod.MCP_TOOL_DEFINITIONS || []),
    ...(mcpToolsMod.MCP_WRITE_TOOL_DEFINITIONS || []),
    ...(mcpSessionMod?.MCP_SESSION_TOOL_DEFINITIONS || []),
  ];
  const mcpOutputSchemas = mcpToolsMod.MCP_TOOL_OUTPUT_SCHEMAS || {};
  /** @type {Record<string, any>} */
  const mcpTools = {};
  for (const def of allMcpDefs) {
    const outEntry = mcpOutputSchemas[def.name];
    mcpTools[def.name] = {
      writeTool: writeNames.has(def.name),
      ...(sessionNames.has(def.name) ? { sessionTool: true } : {}),
      annotations: {
        readOnlyHint: typeof def.annotations?.readOnlyHint === 'boolean' ? def.annotations.readOnlyHint : false,
        // Preserve omission here. The comparator applies the MCP default, but
        // only an explicit hint can correct a historical annotation.
        ...(typeof def.annotations?.destructiveHint === 'boolean' ? { destructiveHint: def.annotations.destructiveHint } : {}),
        idempotentHint: typeof def.annotations?.idempotentHint === 'boolean' ? def.annotations.idempotentHint : false,
        openWorldHint: typeof def.annotations?.openWorldHint === 'boolean' ? def.annotations.openWorldHint : true,
      },
      inputSchema: stripSchemaProse(def.inputSchema || {}),
      outputVariants: outEntry?.variants
        ? Object.fromEntries(Object.entries(outEntry.variants).map(([k, v]) => [k, stripSchemaProse(v)]))
        : {},
    };
  }

  // 3. ESM API exports resolved via Node ESM condition order + `.d.ts` declarations + referenced public typedef shapes
  const packageExports = isPlainObject(pkg.exports) ? pkg.exports : {};
  /** @type {string[]} */
  const targetRelPaths = [];
  /** @type {string[]} */
  const typesRelPaths = [];
  for (const subpath of Object.keys(packageExports).sort()) {
    const targetRel = resolveExportEntryTarget(packageExports[subpath]);
    if (targetRel && !targetRelPaths.includes(targetRel)) {
      targetRelPaths.push(targetRel);
    }
    const typesRel = resolveExportTypesTarget(packageExports[subpath]);
    if (typesRel && !typesRelPaths.includes(typesRel)) {
      typesRelPaths.push(typesRel);
    }
  }
  // Extract non-root targets first so re-exports (e.g. `src/api.js` re-exporting from `src/json-contracts.js`) inherit full JSDoc signatures.
  const orderedTargets = [
    ...targetRelPaths.filter((p) => p !== resolveExportEntryTarget(packageExports['.'])),
    ...targetRelPaths.filter((p) => p === resolveExportEntryTarget(packageExports['.'])),
  ];
  /** @type {Record<string, Record<string, any>>} */
  const modules = {};
  /** @type {Record<string, any>} */
  const sharedReexportSources = {};
  const absRoot = path.resolve(repoRoot);
  for (const relPath of orderedTargets) {
    const absTarget = path.resolve(absRoot, relPath);
    if (!absTarget.startsWith(absRoot + path.sep)) {
      throw new Error(`Package export target "${relPath}" escapes repository root`);
    }
    const syms = await extractModuleContract(absTarget, sharedReexportSources);
    modules[relPath] = syms;
    Object.assign(sharedReexportSources, syms);
  }

  /** @type {Record<string, string[]>} */
  const declarations = {};
  for (const relPath of typesRelPaths.sort()) {
    const absTypes = path.resolve(absRoot, relPath);
    if (!absTypes.startsWith(absRoot + path.sep)) {
      throw new Error(`Package types target "${relPath}" escapes repository root`);
    }
    if (fs.existsSync(absTypes)) {
      declarations[relPath] = parseDtsExportedSymbols(fs.readFileSync(absTypes, 'utf8'));
    }
  }

  const typesPath = path.join(repoRoot, 'src', 'types.js');
  const typedefCatalog = fs.existsSync(typesPath) ? parseTypedefCatalog(fs.readFileSync(typesPath, 'utf8')) : {};
  const typedefs = extractReferencedTypedefs(modules, typedefCatalog);

  return canonicalizeJson({
    snapshotSchemaVersion: SNAPSHOT_SCHEMA_VERSION,
    version: semver.raw,
    major: semver.major,
    cliJson: {
      schemaVersion: jsonContractsMod.JSON_SCHEMA_VERSION,
      commands: cliCommands,
    },
    mcpTools: {
      tools: mcpTools,
    },
    esmApi: {
      packageExports,
      modules,
      declarations,
      typedefs,
    },
  });
}

// ── Internal consistency check for HEAD ─────────────────────────────────────

/**
 * Verify that HEAD's live declarative schemas cover every CLI `--json` command/variant
 * and every MCP tool without orphans or missing definitions.
 *
 * @param {string} repoRoot
 * @returns {Promise<{ ok: boolean, errors: string[] }>}
 */
export async function checkLiveSchemaConsistency(repoRoot) {
  /** @type {string[]} */
  const errors = [];
  const cacheBust = `?consistency=${Date.now()}`;
  const [jsonContractsMod, cliSchemasMod, mcpServerMod, mcpToolsMod, mcpSessionMod] = await Promise.all([
    import(pathToFileURL(path.join(repoRoot, 'src', 'json-contracts.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'cli-json-schemas.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'mcp-server.js')).href + cacheBust),
    import(pathToFileURL(path.join(repoRoot, 'src', 'mcp-server-tools.js')).href + cacheBust),
    importOptionalModule(path.join(repoRoot, 'src', 'mcp-server-session.js'), cacheBust),
  ]);

  const contractCmds = new Set(Object.keys(jsonContractsMod.CLI_JSON_CONTRACTS));
  const schemaCmds = new Set(Object.keys(cliSchemasMod.CLI_JSON_OUTPUT_SCHEMAS));
  for (const cmd of contractCmds) {
    if (!schemaCmds.has(cmd)) {
      errors.push(`CLI_JSON_OUTPUT_SCHEMAS is missing command "${cmd}" declared in CLI_JSON_CONTRACTS`);
      continue;
    }
    const meta = jsonContractsMod.CLI_JSON_CONTRACTS[cmd];
    const declaredVariants = new Set(meta.variants || []);
    const variants = cliSchemasMod.CLI_JSON_OUTPUT_SCHEMAS[cmd]?.variants || {};
    for (const v of declaredVariants) {
      if (!Object.prototype.hasOwnProperty.call(variants, v)) {
        errors.push(`CLI_JSON_OUTPUT_SCHEMAS.${cmd} is missing variant "${v}" declared in CLI_JSON_CONTRACTS`);
      }
    }
    for (const v of Object.keys(variants)) {
      if (!declaredVariants.has(v)) {
        errors.push(`CLI_JSON_OUTPUT_SCHEMAS.${cmd} has orphan variant "${v}" absent from CLI_JSON_CONTRACTS.${cmd}.variants`);
      }
    }
  }
  for (const cmd of schemaCmds) {
    if (!contractCmds.has(cmd)) {
      errors.push(`CLI_JSON_OUTPUT_SCHEMAS has orphan command "${cmd}" absent from CLI_JSON_CONTRACTS`);
    }
  }

  const allMcpDefs = [
    ...(mcpServerMod.MCP_TOOL_DEFINITIONS || []),
    ...(mcpToolsMod.MCP_WRITE_TOOL_DEFINITIONS || []),
    ...(mcpSessionMod?.MCP_SESSION_TOOL_DEFINITIONS || []),
  ];
  const definedTools = new Set(allMcpDefs.map((t) => t.name));
  const outputTools = new Set(Object.keys(mcpToolsMod.MCP_TOOL_OUTPUT_SCHEMAS || {}));
  for (const name of definedTools) {
    if (!outputTools.has(name)) {
      errors.push(`MCP_TOOL_OUTPUT_SCHEMAS is missing tool "${name}"`);
    } else {
      const variants = mcpToolsMod.MCP_TOOL_OUTPUT_SCHEMAS[name]?.variants || {};
      if (Object.keys(variants).length === 0) {
        errors.push(`MCP_TOOL_OUTPUT_SCHEMAS.${name} declares zero output variants`);
      }
    }
  }
  for (const name of outputTools) {
    if (!definedTools.has(name)) {
      errors.push(`MCP_TOOL_OUTPUT_SCHEMAS has orphan tool "${name}" not registered in MCP tool definitions`);
    }
  }

  return { ok: errors.length === 0, errors };
}

// ── JSON Schema semver comparator (covariant outputs / contravariant inputs) ─

/**
 * @param {unknown} typeField
 * @returns {string[] | null}
 */
function normalizeSchemaTypes(typeField) {
  if (typeField === undefined) return null;
  return Array.isArray(typeField) ? [...typeField] : [String(typeField)];
}

/**
 * True if single JSON Schema type `sub` is a subtype of `sup` (`integer <: number`).
 *
 * @param {string} sub
 * @param {string} sup
 * @returns {boolean}
 */
function isJsonTypeSubtype(sub, sup) {
  if (sub === sup) return true;
  if (sub === 'integer' && sup === 'number') return true;
  return false;
}

/**
 * True if every type in `subTypes` is accepted by `supTypes`.
 *
 * @param {string[] | null} subTypes
 * @param {string[] | null} supTypes
 * @returns {boolean}
 */
function areJsonTypesAssignable(subTypes, supTypes) {
  if (supTypes === null) return true;
  if (subTypes === null) return false;
  return subTypes.every((st) => supTypes.some((gt) => isJsonTypeSubtype(st, gt)));
}

const SUPPORTED_JSON_SCHEMA_KEYWORDS = new Set([
  'type',
  'const',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'oneOf',
  'anyOf',
]);

/**
 * Return true if a concrete scalar matches a JSON Schema type name (`integer` matches `number`).
 *
 * @param {unknown} val
 * @param {string} typeName
 * @returns {boolean}
 */
function scalarMatchesType(val, typeName) {
  if (typeName === 'null') return val === null;
  if (typeName === 'array') return Array.isArray(val);
  if (typeName === 'object') return isPlainObject(val);
  if (typeName === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (typeName === 'number') return typeof val === 'number' && Number.isFinite(val);
  return typeof val === typeName;
}

/**
 * Produce a canonical JSON string key for structural equality comparisons (`const`, `enum`).
 *
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJsonKey(value) {
  return JSON.stringify(canonicalizeJson(value));
}

/**
 * Check whether `list` contains a value structurally equal to `target` under JSON semantics.
 *
 * @param {readonly unknown[]} list
 * @param {unknown} target
 * @returns {boolean}
 */
function jsonArrayIncludes(list, target) {
  const key = canonicalJsonKey(target);
  return list.some((item) => canonicalJsonKey(item) === key);
}

/**
 * Conservative overlap test for JSON Schema branches (`oneOf` exclusivity checking).
 * Returns `false` only when `a` and `b` are provably disjoint; otherwise returns `true`.
 *
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {boolean}
 */
function schemasCanOverlap(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return true;
  const typesA = normalizeSchemaTypes(a.type);
  const typesB = normalizeSchemaTypes(b.type);
  if (typesA && typesB) {
    const anyTypeOverlap = typesA.some((ta) => typesB.some((tb) => isJsonTypeSubtype(ta, tb) || isJsonTypeSubtype(tb, ta)));
    if (!anyTypeOverlap) return false;
  }
  const hasConstA = Object.prototype.hasOwnProperty.call(a, 'const');
  const hasConstB = Object.prototype.hasOwnProperty.call(b, 'const');
  if (hasConstA && hasConstB && canonicalJsonKey(a.const) !== canonicalJsonKey(b.const)) return false;
  if (hasConstA && typesB && !typesB.some((tb) => scalarMatchesType(a.const, tb))) return false;
  if (hasConstB && typesA && !typesA.some((ta) => scalarMatchesType(b.const, ta))) return false;
  if (hasConstA && Array.isArray(b.enum) && !jsonArrayIncludes(b.enum, a.const)) return false;
  if (hasConstB && Array.isArray(a.enum) && !jsonArrayIncludes(a.enum, b.const)) return false;
  if (Array.isArray(a.enum) && Array.isArray(b.enum) && !a.enum.some((v) => jsonArrayIncludes(b.enum, v))) return false;
  if (typeof a.maximum === 'number' && typeof b.minimum === 'number' && a.maximum < b.minimum) return false;
  if (typeof b.maximum === 'number' && typeof a.minimum === 'number' && b.maximum < a.minimum) return false;
  if (isPlainObject(a.properties) && isPlainObject(b.properties)) {
    const reqA = new Set(Array.isArray(a.required) ? a.required : []);
    const reqB = new Set(Array.isArray(b.required) ? b.required : []);
    for (const key of reqA) {
      if (reqB.has(key) && a.properties[key] && b.properties[key] && !schemasCanOverlap(a.properties[key], b.properties[key])) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Infer the JSON Schema type name of a concrete JSON value (`integer` for integers).
 *
 * @param {unknown} val
 * @returns {string}
 */
function inferJsonTypeFromValue(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) return 'array';
  if (typeof val === 'number') return Number.isInteger(val) ? 'integer' : 'number';
  return typeof val;
}

/**
 * Compute effective JSON types for a schema node, including types established by `const`,
 * `enum`, or `oneOf`/`anyOf` branches when the parent omits a top-level `type` keyword.
 *
 * @param {Record<string, any>} schema
 * @returns {string[] | null}
 */
function effectiveSchemaTypes(schema) {
  if (!isPlainObject(schema)) return null;
  const direct = normalizeSchemaTypes(schema.type);
  if (direct) return direct;
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    return [inferJsonTypeFromValue(schema.const)];
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return [...new Set(schema.enum.map((v) => inferJsonTypeFromValue(v)))];
  }
  const branches = Array.isArray(schema.oneOf)
    ? schema.oneOf
    : Array.isArray(schema.anyOf)
      ? schema.anyOf
      : null;
  if (!branches || branches.length === 0) return null;
  /** @type {Set<string>} */
  const collected = new Set();
  for (const branch of branches) {
    const branchTypes = effectiveSchemaTypes(branch);
    if (!branchTypes) return null;
    for (const t of branchTypes) collected.add(t);
  }
  return [...collected];
}

/**
 * Intersect two JSON Schema type lists (`integer` refines `number`).
 *
 * @param {string[]} typesA
 * @param {string[]} typesB
 * @returns {string[]}
 */
function intersectJsonTypes(typesA, typesB) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const ta of typesA) {
    for (const tb of typesB) {
      if (ta === tb) out.add(ta);
      else if (ta === 'integer' && tb === 'number') out.add('integer');
      else if (tb === 'integer' && ta === 'number') out.add('integer');
    }
  }
  return [...out].sort();
}

/**
 * Compute the logical intersection (`a AND b`) of two JSON Schema nodes so sibling constraints
 * on a parent schema are never overwritten by a looser `oneOf`/`anyOf` branch.
 * Returns `{ ok: false, reason }` (fail-closed) when constraints conflict or cannot be intersected.
 *
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {{ ok: true, schema: Record<string, any> } | { ok: false, reason: string }}
 */
function intersectSchemaNodes(a, b) {
  if (!isPlainObject(a) || Object.keys(a).length === 0) return { ok: true, schema: isPlainObject(b) ? { ...b } : {} };
  if (!isPlainObject(b) || Object.keys(b).length === 0) return { ok: true, schema: { ...a } };
  if (canonicalJsonKey(a) === canonicalJsonKey(b)) return { ok: true, schema: { ...a } };

  /** @type {Record<string, any>} */
  const out = {};

  // Unsupported or combinator keywords present on both nodes must match or fail closed
  const allKeys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of allKeys) {
    if (!SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key) || key === 'oneOf' || key === 'anyOf') {
      const inA = Object.prototype.hasOwnProperty.call(a, key);
      const inB = Object.prototype.hasOwnProperty.call(b, key);
      if (inA && inB && canonicalJsonKey(a[key]) !== canonicalJsonKey(b[key])) {
        return { ok: false, reason: `cannot intersect conflicting "${key}" constraints between parent and branch` };
      }
      out[key] = inA ? a[key] : b[key];
    }
  }

  // `type` intersection
  const typesA = normalizeSchemaTypes(a.type);
  const typesB = normalizeSchemaTypes(b.type);
  if (typesA && typesB) {
    const inter = intersectJsonTypes(typesA, typesB);
    if (inter.length === 0) {
      return { ok: false, reason: `disjoint parent/branch types (${typesA.join('|')} vs ${typesB.join('|')})` };
    }
    out.type = inter.length === 1 ? inter[0] : inter;
  } else if (typesA) {
    out.type = typesA.length === 1 ? typesA[0] : typesA;
  } else if (typesB) {
    out.type = typesB.length === 1 ? typesB[0] : typesB;
  }

  // `const` / `enum` intersection using structural JSON equality
  const allowedA = Object.prototype.hasOwnProperty.call(a, 'const') ? [a.const] : Array.isArray(a.enum) ? a.enum : null;
  const allowedB = Object.prototype.hasOwnProperty.call(b, 'const') ? [b.const] : Array.isArray(b.enum) ? b.enum : null;
  if (allowedA && allowedB) {
    const inter = allowedA.filter((v) => jsonArrayIncludes(allowedB, v));
    if (inter.length === 0) {
      return { ok: false, reason: 'disjoint parent/branch const/enum values' };
    }
    if (inter.length === 1) out.const = inter[0];
    else out.enum = inter;
  } else if (allowedA) {
    if (Object.prototype.hasOwnProperty.call(a, 'const')) out.const = a.const;
    else out.enum = a.enum;
  } else if (allowedB) {
    if (Object.prototype.hasOwnProperty.call(b, 'const')) out.const = b.const;
    else out.enum = b.enum;
  }

  // Lower bounds take max; upper bounds take min
  for (const key of ['minimum', 'minLength', 'minItems']) {
    const hasA = typeof a[key] === 'number';
    const hasB = typeof b[key] === 'number';
    if (hasA && hasB) out[key] = Math.max(a[key], b[key]);
    else if (hasA) out[key] = a[key];
    else if (hasB) out[key] = b[key];
  }
  for (const key of ['maximum', 'maxLength', 'maxItems']) {
    const hasA = typeof a[key] === 'number';
    const hasB = typeof b[key] === 'number';
    if (hasA && hasB) out[key] = Math.min(a[key], b[key]);
    else if (hasA) out[key] = a[key];
    else if (hasB) out[key] = b[key];
  }

  // `required` takes union
  if (Array.isArray(a.required) || Array.isArray(b.required)) {
    out.required = [
      ...new Set([
        ...(Array.isArray(a.required) ? a.required : []),
        ...(Array.isArray(b.required) ? b.required : []),
      ]),
    ].sort();
  }

  // `properties` intersects overlapping property schemas recursively
  if (isPlainObject(a.properties) || isPlainObject(b.properties)) {
    const propsA = isPlainObject(a.properties) ? a.properties : {};
    const propsB = isPlainObject(b.properties) ? b.properties : {};
    /** @type {Record<string, any>} */
    const props = {};
    for (const key of new Set([...Object.keys(propsA), ...Object.keys(propsB)])) {
      const hasA = Object.prototype.hasOwnProperty.call(propsA, key);
      const hasB = Object.prototype.hasOwnProperty.call(propsB, key);
      if (hasA && hasB) {
        const sub = intersectSchemaNodes(propsA[key], propsB[key]);
        if (sub.ok === false) return { ok: false, reason: `property "${key}": ${sub.reason}` };
        props[key] = sub.schema;
      } else {
        props[key] = hasA ? propsA[key] : propsB[key];
      }
    }
    out.properties = props;
  }

  // `items` intersects recursively when present on both
  if (isPlainObject(a.items) && isPlainObject(b.items)) {
    const sub = intersectSchemaNodes(a.items, b.items);
    if (sub.ok === false) return { ok: false, reason: `items: ${sub.reason}` };
    out.items = sub.schema;
  } else if (a.items !== undefined) {
    out.items = a.items;
  } else if (b.items !== undefined) {
    out.items = b.items;
  }

  // `additionalProperties`: `false` dominates; two schema objects intersect recursively
  const hasAddlA = Object.prototype.hasOwnProperty.call(a, 'additionalProperties');
  const hasAddlB = Object.prototype.hasOwnProperty.call(b, 'additionalProperties');
  if (hasAddlA || hasAddlB) {
    if (a.additionalProperties === false || b.additionalProperties === false) {
      out.additionalProperties = false;
    } else if (isPlainObject(a.additionalProperties) && isPlainObject(b.additionalProperties)) {
      const sub = intersectSchemaNodes(a.additionalProperties, b.additionalProperties);
      if (sub.ok === false) return { ok: false, reason: `additionalProperties: ${sub.reason}` };
      out.additionalProperties = sub.schema;
    } else if (isPlainObject(a.additionalProperties)) {
      out.additionalProperties = a.additionalProperties;
    } else if (isPlainObject(b.additionalProperties)) {
      out.additionalProperties = b.additionalProperties;
    } else {
      out.additionalProperties = hasAddlA ? a.additionalProperties : b.additionalProperties;
    }
  }

  return { ok: true, schema: out };
}

/**
 * Intersect sibling constraints from `parent` (excluding `activeKeyword`) onto a `oneOf`/`anyOf` `branch`
 * so parent bounds/types/properties are never weakened or overwritten by a branch.
 *
 * @param {Record<string, any>} parent
 * @param {Record<string, any>} branch
 * @param {'oneOf' | 'anyOf'} activeKeyword
 * @returns {{ ok: true, schema: Record<string, any> } | { ok: false, reason: string }}
 */
function mergeBranchWithSiblings(parent, branch, activeKeyword) {
  /** @type {Record<string, any>} */
  const siblings = {};
  for (const [k, v] of Object.entries(parent)) {
    if (k === activeKeyword) continue;
    siblings[k] = v;
  }
  if (!isPlainObject(branch)) return { ok: true, schema: siblings };
  return intersectSchemaNodes(siblings, branch);
}

/**
 * Compare a baseline JSON Schema against a current JSON Schema.
 *
 * - `direction: 'output'` (covariant): every value produced by `curr` must be valid under `base`,
 *   and every baseline property must remain present with compatible type (adding properties is additive).
 * - `direction: 'input'` (contravariant): every value accepted by `base` must remain valid under `curr`
 *   (adding optional properties to closed objects, adding enum values, or relaxing bounds is additive).
 *
 * @param {Record<string, any>} base
 * @param {Record<string, any>} curr
 * @param {{
 *   direction: 'input' | 'output',
 *   surface: 'cliJson' | 'mcpTools',
 *   path: string,
 *   breaking: BreakingFinding[],
 *   additive: AdditiveFinding[],
 * }} ctx
 */
export function compareJsonSchemaCompatibility(base, curr, ctx) {
  const { direction, surface, path: fieldPath, breaking, additive } = ctx;
  if (!base || typeof base !== 'object') return;
  if (!curr || typeof curr !== 'object') {
    breaking.push({ surface, path: fieldPath, reason: 'schema removed or replaced with non-object' });
    return;
  }

  // Canonical equality short-circuit: an unchanged schema is always compatible with itself.
  if (JSON.stringify(canonicalizeJson(base)) === JSON.stringify(canonicalizeJson(curr))) {
    return;
  }

  // Fail closed when any unsupported validation keyword (e.g. `pattern`, `format`, `not`, `allOf`) changes
  const allKeywords = new Set([...Object.keys(base), ...Object.keys(curr)]);
  for (const key of [...allKeywords].sort()) {
    if (SUPPORTED_JSON_SCHEMA_KEYWORDS.has(key)) continue;
    const baseVal = JSON.stringify(canonicalizeJson(base[key]));
    const currVal = JSON.stringify(canonicalizeJson(curr[key]));
    if (baseVal !== currVal) {
      breaking.push({
        surface,
        path: `${fieldPath}.${key}`,
        reason: `unsupported schema constraint "${key}" changed and cannot be verified backwards-compatible`,
      });
    }
  }

  // Handle `oneOf` and `anyOf` combinators by merging outer sibling constraints into each branch,
  // then returning directly so the combinator wrapper is not re-checked as an empty object schema.
  for (const keyword of /** @type {const} */ (['oneOf', 'anyOf'])) {
    const baseBranchesRaw = Array.isArray(base[keyword]) ? base[keyword] : null;
    const currBranchesRaw = Array.isArray(curr[keyword]) ? curr[keyword] : null;
    if (!baseBranchesRaw && !currBranchesRaw) continue;
    const baseMerged = baseBranchesRaw ? baseBranchesRaw.map((b) => mergeBranchWithSiblings(base, b, keyword)) : [{ ok: true, schema: base }];
    const currMerged = currBranchesRaw ? currBranchesRaw.map((b) => mergeBranchWithSiblings(curr, b, keyword)) : [{ ok: true, schema: curr }];
    const failedBase = baseMerged.find((r) => !r.ok);
    const failedCurr = currMerged.find((r) => !r.ok);
    if (failedBase || failedCurr) {
      const errReason = (!failedBase ? /** @type {{ ok: false, reason: string }} */ (failedCurr) : /** @type {{ ok: false, reason: string }} */ (failedBase)).reason;
      breaking.push({
        surface,
        path: fieldPath,
        reason: `${keyword} parent/branch constraints could not be intersected safely (${errReason})`,
      });
      return;
    }
    const baseBranches = baseMerged.map((r) => /** @type {{ ok: true, schema: Record<string, any> }} */ (r).schema);
    const currBranches = currMerged.map((r) => /** @type {{ ok: true, schema: Record<string, any> }} */ (r).schema);
    const checkList = direction === 'output' ? currBranches : baseBranches;
    const targetList = direction === 'output' ? baseBranches : currBranches;
    const targetHasOneOf = keyword === 'oneOf' && (direction === 'output' ? Boolean(baseBranchesRaw) : Boolean(currBranchesRaw));
    for (let i = 0; i < checkList.length; i++) {
      const candidate = checkList[i];
      /** @type {AdditiveFinding[] | null} */
      let matchedAdditive = null;
      const matchesAny = targetList.some((target) => {
        /** @type {BreakingFinding[]} */
        const probeBreaking = [];
        /** @type {AdditiveFinding[]} */
        const probeAdditive = [];
        compareJsonSchemaCompatibility(
          direction === 'output' ? target : candidate,
          direction === 'output' ? candidate : target,
          { direction, surface, path: fieldPath, breaking: probeBreaking, additive: probeAdditive }
        );
        if (probeBreaking.length === 0) {
          matchedAdditive = probeAdditive;
          return true;
        }
        return false;
      });
      if (!matchesAny) {
        breaking.push({
          surface,
          path: fieldPath,
          reason:
            direction === 'output'
              ? `output ${keyword} branch[${i}] is not backwards-compatible with baseline schema`
              : `baseline input ${keyword} branch[${i}] is no longer accepted by current schema`,
        });
      } else {
        if (matchedAdditive) additive.push(...matchedAdditive);
        if (targetHasOneOf) {
          const overlappingCount = targetList.filter((target) => schemasCanOverlap(candidate, target)).length;
          if (overlappingCount > 1) {
            breaking.push({
              surface,
              path: fieldPath,
              reason:
                direction === 'output'
                  ? `output oneOf branch[${i}] can match ${overlappingCount} baseline oneOf branches (violates exclusivity)`
                  : `baseline input branch[${i}] can match ${overlappingCount} current oneOf branches (violates exclusivity)`,
            });
          }
        }
      }
    }
    return;
  }

  // 1. Types (derived from top-level `type` or branch types)
  const baseTypes = effectiveSchemaTypes(base);
  const currTypes = effectiveSchemaTypes(curr);
  if (direction === 'output') {
    if (!areJsonTypesAssignable(currTypes, baseTypes)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output type changed incompatibly from ${(baseTypes || ['any']).join('|')} to ${(currTypes || ['any']).join('|')}`,
      });
      return;
    }
  } else if (!areJsonTypesAssignable(baseTypes, currTypes)) {
    breaking.push({
      surface,
      path: fieldPath,
      reason: `input type narrowed/changed incompatibly from ${(baseTypes || ['any']).join('|')} to ${(currTypes || ['any']).join('|')}`,
    });
    return;
  }

  // 2. `const` and `enum` normalized to finite value sets (`{ const: 'x' }` === `{ enum: ['x'] }`)
  const baseAllowed = Object.prototype.hasOwnProperty.call(base, 'const')
    ? [base.const]
    : Array.isArray(base.enum)
      ? base.enum
      : null;
  const currAllowed = Object.prototype.hasOwnProperty.call(curr, 'const')
    ? [curr.const]
    : Array.isArray(curr.enum)
      ? curr.enum
      : null;

  if (direction === 'output') {
    if (baseAllowed !== null) {
      if (currAllowed === null) {
        breaking.push({
          surface,
          path: fieldPath,
          reason: `output allowed values ${JSON.stringify(baseAllowed)} were widened to unrestricted type`,
        });
      } else {
        for (const val of currAllowed) {
          if (!jsonArrayIncludes(baseAllowed, val)) {
            breaking.push({
              surface,
              path: fieldPath,
              reason: `output allowed values widened with unexpected value ${JSON.stringify(val)}`,
            });
          }
        }
      }
    }
  } else if (currAllowed !== null) {
    if (baseAllowed === null) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `previously unrestricted input was narrowed to ${JSON.stringify(currAllowed)}`,
      });
    } else {
      for (const val of baseAllowed) {
        if (!jsonArrayIncludes(currAllowed, val)) {
          breaking.push({
            surface,
            path: fieldPath,
            reason: `input enum/const value ${JSON.stringify(val)} was removed`,
          });
        }
      }
      for (const val of currAllowed) {
        if (!jsonArrayIncludes(baseAllowed, val)) {
          additive.push({ surface, path: fieldPath, detail: `added input enum value ${JSON.stringify(val)}` });
        }
      }
    }
  }

  // 3. Numeric, string & array bounds
  if (direction === 'input') {
    if (typeof curr.minimum === 'number' && (typeof base.minimum !== 'number' || curr.minimum > base.minimum)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input minimum tightened from ${base.minimum ?? 'unbounded'} to ${curr.minimum}`,
      });
    }
    if (typeof curr.maximum === 'number' && (typeof base.maximum !== 'number' || curr.maximum < base.maximum)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input maximum tightened from ${base.maximum ?? 'unbounded'} to ${curr.maximum}`,
      });
    }
    const baseMinLen = typeof base.minLength === 'number' ? base.minLength : 0;
    if (typeof curr.minLength === 'number' && curr.minLength > baseMinLen) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input minLength tightened from ${baseMinLen} to ${curr.minLength}`,
      });
    }
    if (typeof curr.maxLength === 'number' && (typeof base.maxLength !== 'number' || curr.maxLength < base.maxLength)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input maxLength tightened from ${base.maxLength ?? 'unbounded'} to ${curr.maxLength}`,
      });
    }
    if (typeof curr.minItems === 'number' && curr.minItems > (typeof base.minItems === 'number' ? base.minItems : 0)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input minItems tightened from ${base.minItems ?? 0} to ${curr.minItems}`,
      });
    }
    if (typeof curr.maxItems === 'number' && (typeof base.maxItems !== 'number' || curr.maxItems < base.maxItems)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `input maxItems tightened from ${base.maxItems ?? 'unbounded'} to ${curr.maxItems}`,
      });
    }
  } else {
    if (typeof base.minimum === 'number' && (typeof curr.minimum !== 'number' || curr.minimum < base.minimum)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output minimum weakened from ${base.minimum} to ${curr.minimum ?? 'unbounded'}`,
      });
    }
    if (typeof base.maximum === 'number' && (typeof curr.maximum !== 'number' || curr.maximum > base.maximum)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output maximum weakened from ${base.maximum} to ${curr.maximum ?? 'unbounded'}`,
      });
    }
    const currMinLen = typeof curr.minLength === 'number' ? curr.minLength : 0;
    if (typeof base.minLength === 'number' && base.minLength > 0 && currMinLen < base.minLength) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output minLength weakened from ${base.minLength} to ${currMinLen}`,
      });
    }
    if (typeof base.maxLength === 'number' && (typeof curr.maxLength !== 'number' || curr.maxLength > base.maxLength)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output maxLength weakened from ${base.maxLength} to ${curr.maxLength ?? 'unbounded'}`,
      });
    }
    if (typeof base.minItems === 'number' && base.minItems > 0 && (typeof curr.minItems !== 'number' || curr.minItems < base.minItems)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output minItems weakened from ${base.minItems} to ${curr.minItems ?? 0}`,
      });
    }
    if (typeof base.maxItems === 'number' && (typeof curr.maxItems !== 'number' || curr.maxItems > base.maxItems)) {
      breaking.push({
        surface,
        path: fieldPath,
        reason: `output maxItems weakened from ${base.maxItems} to ${curr.maxItems ?? 'unbounded'}`,
      });
    }
  }

  // 4. Object properties, `required`, and `additionalProperties`
  const baseProps = base.properties && typeof base.properties === 'object' ? base.properties : {};
  const currProps = curr.properties && typeof curr.properties === 'object' ? curr.properties : {};
  const baseReq = new Set(Array.isArray(base.required) ? base.required : []);
  const currReq = new Set(Array.isArray(curr.required) ? curr.required : []);

  const baseAddl = base.additionalProperties;
  const currAddl = curr.additionalProperties;
  const baseAddlClosed = baseAddl === false;
  const currAddlClosed = currAddl === false;
  const baseAddlSchema = isPlainObject(baseAddl) ? baseAddl : {};
  const currAddlSchema = isPlainObject(currAddl) ? currAddl : {};

  if (direction === 'input' && !baseAddlClosed && currAddlClosed) {
    breaking.push({
      surface,
      path: fieldPath,
      reason: 'input schema changed additionalProperties from open to false',
    });
  } else if (direction === 'output' && baseAddlClosed && !currAddlClosed) {
    breaking.push({
      surface,
      path: fieldPath,
      reason: 'closed output schema opened additionalProperties',
    });
  } else if (!baseAddlClosed && !currAddlClosed && (isPlainObject(baseAddl) || isPlainObject(currAddl))) {
    compareJsonSchemaCompatibility(baseAddlSchema, currAddlSchema, {
      direction,
      surface,
      path: `${fieldPath}.*`,
      breaking,
      additive,
    });
  }

  for (const propName of Object.keys(baseProps).sort()) {
    const propPath = `${fieldPath}.${propName}`;
    if (!Object.prototype.hasOwnProperty.call(currProps, propName)) {
      breaking.push({
        surface,
        path: propPath,
        reason: direction === 'input' ? `input property "${propName}" was removed` : `output property "${propName}" was removed`,
      });
      continue;
    }
    if (direction === 'output' && baseReq.has(propName) && !currReq.has(propName)) {
      breaking.push({
        surface,
        path: propPath,
        reason: `required output property "${propName}" became optional`,
      });
    }
    if (direction === 'input' && !baseReq.has(propName) && currReq.has(propName)) {
      breaking.push({
        surface,
        path: propPath,
        reason: `optional input property "${propName}" became required`,
      });
    }
    compareJsonSchemaCompatibility(baseProps[propName], currProps[propName], {
      direction,
      surface,
      path: propPath,
      breaking,
      additive,
    });
  }

  // Check properties newly added in `curr` against baseline's `additionalProperties` rule
  for (const propName of Object.keys(currProps).sort()) {
    if (Object.prototype.hasOwnProperty.call(baseProps, propName)) continue;
    const propPath = `${fieldPath}.${propName}`;
    if (direction === 'input') {
      if (currReq.has(propName)) {
        breaking.push({
          surface,
          path: propPath,
          reason: `new required input property "${propName}" added`,
        });
      } else if (!baseAddlClosed) {
        // Open baseline object previously allowed values matching `baseAddlSchema`; narrowing that key breaks callers.
        compareJsonSchemaCompatibility(baseAddlSchema, currProps[propName], {
          direction: 'input',
          surface,
          path: propPath,
          breaking,
          additive,
        });
      } else {
        additive.push({
          surface,
          path: propPath,
          detail: `added optional input property "${propName}"`,
        });
      }
    } else if (baseAddlClosed) {
      breaking.push({
        surface,
        path: propPath,
        reason: `closed output schema added property "${propName}" rejected by baseline additionalProperties: false`,
      });
    } else if (isPlainObject(baseAddl)) {
      /** @type {BreakingFinding[]} */
      const addlBreaking = [];
      compareJsonSchemaCompatibility(baseAddl, currProps[propName], {
        direction: 'output',
        surface,
        path: propPath,
        breaking: addlBreaking,
        additive,
      });
      if (addlBreaking.length > 0) {
        breaking.push(...addlBreaking);
      } else {
        additive.push({ surface, path: propPath, detail: `added output property "${propName}"` });
      }
    } else {
      additive.push({
        surface,
        path: propPath,
        detail: `added output property "${propName}"`,
      });
    }
  }

  // Check required keys that may not appear in `properties`
  if (direction === 'output') {
    for (const reqKey of baseReq) {
      if (!Object.prototype.hasOwnProperty.call(baseProps, reqKey) && !currReq.has(reqKey)) {
        breaking.push({
          surface,
          path: `${fieldPath}.${reqKey}`,
          reason: `required output property "${reqKey}" was removed`,
        });
      }
    }
  } else {
    for (const reqKey of currReq) {
      if (!Object.prototype.hasOwnProperty.call(currProps, reqKey) && !baseReq.has(reqKey)) {
        breaking.push({
          surface,
          path: `${fieldPath}.${reqKey}`,
          reason: `new required input property "${reqKey}" added`,
        });
      }
    }
  }

  // 5. Array `items`
  if (direction === 'output') {
    if (base.items && !curr.items) {
      breaking.push({
        surface,
        path: `${fieldPath}[]`,
        reason: 'array item schema was removed from output',
      });
    } else if (base.items && curr.items) {
      compareJsonSchemaCompatibility(base.items, curr.items, {
        direction,
        surface,
        path: `${fieldPath}[]`,
        breaking,
        additive,
      });
    }
  } else if (curr.items) {
    // Absent baseline `items` means any element type was accepted; adding input item constraints narrows it.
    compareJsonSchemaCompatibility(base.items || {}, curr.items, {
      direction,
      surface,
      path: `${fieldPath}[]`,
      breaking,
      additive,
    });
  }
}

// ── ESM API TypeNode semver comparator ──────────────────────────────────────

/**
 * Decompose an object or intersection node into `{ bases: Set<string>, properties: Record<string, any> }`,
 * or return `null` if the node is not an object/intersection of refs+objects.
 *
 * @param {TypeNode} node
 * @returns {{ bases: Set<string>, properties: Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }> } | null}
 */
function decomposeObjectShape(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.kind === 'object') {
    return { bases: new Set(), properties: { ...node.properties } };
  }
  if (node.kind === 'intersection' && Array.isArray(node.members)) {
    /** @type {Set<string>} */
    const bases = new Set();
    /** @type {Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }>} */
    const properties = {};
    for (const member of node.members) {
      if (member.kind === 'ref') {
        bases.add(member.name);
      } else if (member.kind === 'object') {
        Object.assign(properties, member.properties || {});
      } else {
        return null;
      }
    }
    return { bases, properties };
  }
  return null;
}

/**
 * Substitute generic template parameter refs (e.g. `T`) inside a TypeNode.
 *
 * @param {TypeNode} node
 * @param {Map<string, TypeNode>} subst
 * @returns {TypeNode}
 */
function substituteTypeParams(node, subst) {
  if (!node || typeof node !== 'object' || subst.size === 0) return node;
  if (node.kind === 'ref' && subst.has(node.name)) {
    return /** @type {TypeNode} */ (subst.get(node.name));
  }
  if (node.kind === 'array') {
    return { ...node, element: substituteTypeParams(node.element, subst) };
  }
  if (node.kind === 'generic') {
    return { ...node, args: (node.args || []).map((a) => substituteTypeParams(a, subst)) };
  }
  if (node.kind === 'union' || node.kind === 'intersection') {
    return { ...node, members: (node.members || []).map((m) => substituteTypeParams(m, subst)) };
  }
  if (node.kind === 'object') {
    /** @type {Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }>} */
    const props = {};
    for (const [k, v] of Object.entries(node.properties || {})) {
      props[k] = v.readonly
        ? { optional: Boolean(v.optional), readonly: true, type: substituteTypeParams(v.type, subst) }
        : { optional: Boolean(v.optional), type: substituteTypeParams(v.type, subst) };
    }
    return { kind: 'object', properties: canonicalizeJson(props) };
  }
  return node;
}

/**
 * Instantiate a named generic typedef (e.g. `ApiResult<T>`, `ApiSuccessEnvelope<T>`) with concrete args.
 *
 * @param {TypeNode} node
 * @param {Record<string, { type: string | TypeNode, template?: string[] }> | undefined} typedefs
 * @returns {TypeNode | null}
 */
function expandGenericTypedef(node, typedefs) {
  if (node?.kind !== 'generic' || !typedefs || !Object.prototype.hasOwnProperty.call(typedefs, node.name)) {
    return null;
  }
  const def = typedefs[node.name];
  const body = typeof def.type === 'string' ? parseTypeExpr(def.type) : def.type;
  const tmpl = Array.isArray(def.template) ? def.template : [];
  /** @type {Map<string, TypeNode>} */
  const subst = new Map();
  for (let i = 0; i < tmpl.length; i++) {
    subst.set(tmpl[i], node.args?.[i] || { kind: 'primitive', name: 'unknown' });
  }
  return substituteTypeParams(body, subst);
}

/**
 * Transform an object/intersection TypeNode so every property becomes optional (`Partial<T>`).
 *
 * @param {TypeNode} node
 * @param {Record<string, { type: string | TypeNode }>} [typedefs]
 * @returns {TypeNode | null}
 */
function expandPartialType(node, typedefs) {
  let target = node;
  if (target?.kind === 'ref' && typedefs && Object.prototype.hasOwnProperty.call(typedefs, target.name)) {
    const def = typedefs[target.name]?.type;
    target = typeof def === 'string' ? parseTypeExpr(def) : def;
  }
  const shape = decomposeObjectShape(target);
  if (!shape) return null;
  /** @type {Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }>} */
  const props = {};
  for (const [k, v] of Object.entries(shape.properties)) {
    props[k] = v.readonly ? { optional: true, readonly: true, type: v.type } : { optional: true, type: v.type };
  }
  const objNode = { kind: 'object', properties: canonicalizeJson(props) };
  if (shape.bases.size === 0) return objNode;
  return {
    kind: 'intersection',
    members: [...[...shape.bases].sort().map((name) => ({ kind: 'generic', name: 'Partial', args: [{ kind: 'ref', name }] })), objNode],
  };
}

/**
 * Compare two parsed ESM API TypeNodes (or canonical type strings) for semver compatibility.
 *
 * - `direction: 'output'`: `curr` must be assignable to `base` (covariant).
 * - `direction: 'input'`: `base` must be assignable to `curr` (contravariant).
 *
 * @param {TypeNode | string} rawBase
 * @param {TypeNode | string} rawCurr
 * @param {{
 *   direction: 'input' | 'output',
 *   path: string,
 *   breaking: BreakingFinding[],
 *   additive: AdditiveFinding[],
 *   baseTypedefs?: Record<string, { type: string | TypeNode }>,
 *   currTypedefs?: Record<string, { type: string | TypeNode }>,
 *   seenPairs?: Set<string>,
 * }} ctx
 */
export function compareApiTypes(rawBase, rawCurr, ctx) {
  let base = typeof rawBase === 'string' ? parseTypeExpr(rawBase) : rawBase;
  let curr = typeof rawCurr === 'string' ? parseTypeExpr(rawCurr) : rawCurr;
  const { direction, path: typePath, breaking, additive, baseTypedefs, currTypedefs } = ctx;
  const seenPairs = ctx.seenPairs || new Set();

  // Expand `Partial<T>` using the corresponding typedef table when comparing against concrete types
  if (base.kind === 'generic' && base.name === 'Partial' && base.args.length === 1) {
    const expanded = expandPartialType(base.args[0], baseTypedefs);
    if (expanded) base = expanded;
  }
  if (curr.kind === 'generic' && curr.name === 'Partial' && curr.args.length === 1) {
    const expanded = expandPartialType(curr.args[0], currTypedefs);
    if (expanded) curr = expanded;
  }

  // Resolve named typedef refs and generic typedef instantiations (e.g. `ApiResult<T>`, `ApiSuccessEnvelope<T>`)
  const baseIsTypedef = base.kind === 'ref' && baseTypedefs && Object.prototype.hasOwnProperty.call(baseTypedefs, base.name);
  const currIsTypedef = curr.kind === 'ref' && currTypedefs && Object.prototype.hasOwnProperty.call(currTypedefs, curr.name);
  const baseExpandedGeneric = expandGenericTypedef(base, baseTypedefs);
  const currExpandedGeneric = expandGenericTypedef(curr, currTypedefs);
  if (baseIsTypedef || currIsTypedef || baseExpandedGeneric || currExpandedGeneric) {
    const pairKey = `${direction}:${canonicalTypeKey(base)}=>${canonicalTypeKey(curr)}`;
    if (seenPairs.has(pairKey)) return;
    const nextSeen = new Set(seenPairs);
    nextSeen.add(pairKey);
    const resolvedBase = baseExpandedGeneric
      ? baseExpandedGeneric
      : baseIsTypedef
        ? (typeof baseTypedefs[base.name].type === 'string' ? parseTypeExpr(/** @type {string} */ (baseTypedefs[base.name].type)) : baseTypedefs[base.name].type)
        : base;
    const resolvedCurr = currExpandedGeneric
      ? currExpandedGeneric
      : currIsTypedef
        ? (typeof currTypedefs[curr.name].type === 'string' ? parseTypeExpr(/** @type {string} */ (currTypedefs[curr.name].type)) : currTypedefs[curr.name].type)
        : curr;
    compareApiTypes(resolvedBase, resolvedCurr, {
      direction,
      path: typePath,
      breaking,
      additive,
      baseTypedefs,
      currTypedefs,
      seenPairs: nextSeen,
    });
    return;
  }

  const hasTypedefDiff =
    baseTypedefs &&
    currTypedefs &&
    (() => {
      /** @type {Set<string>} */
      const visited = new Set();
      /** @type {Set<string>} */
      const initial = new Set();
      collectReferencedTypeNames(base, initial);
      collectReferencedTypeNames(curr, initial);
      const queue = [...initial];
      while (queue.length > 0) {
        const r = queue.shift();
        if (!r || visited.has(r)) continue;
        visited.add(r);
        const bDef = baseTypedefs[r]?.type;
        const cDef = currTypedefs[r]?.type;
        if (bDef === undefined && cDef === undefined) continue;
        if (bDef !== cDef) return true;
        const node = typeof bDef === 'string' ? parseTypeExpr(bDef) : bDef;
        /** @type {Set<string>} */
        const nested = new Set();
        collectReferencedTypeNames(node, nested);
        for (const n of nested) {
          if (!visited.has(n)) queue.push(n);
        }
      }
      return false;
    })();

  if (!hasTypedefDiff && canonicalTypeKey(base) === canonicalTypeKey(curr)) return;

  const sub = direction === 'output' ? curr : base;
  const sup = direction === 'output' ? base : curr;

  // Top types (`any`, `unknown`)
  if (sup.kind === 'primitive' && (sup.name === 'unknown' || sup.name === 'any')) {
    return;
  }

  // Concrete object shapes are assignable to `Record<string, any>` / `Record<string, unknown>`
  if (
    sup.kind === 'generic' &&
    sup.name === 'Record' &&
    sup.args.length === 2 &&
    sup.args[0]?.kind === 'primitive' &&
    sup.args[0]?.name === 'string' &&
    sup.args[1]?.kind === 'primitive' &&
    (sup.args[1]?.name === 'any' || sup.args[1]?.name === 'unknown') &&
    decomposeObjectShape(sub) !== null
  ) {
    return;
  }

  // Unions
  if (sub.kind === 'union' && Array.isArray(sub.members)) {
    for (const member of sub.members) {
      /** @type {BreakingFinding[]} */
      const memberBreaking = [];
      /** @type {AdditiveFinding[]} */
      const memberAdditive = [];
      compareApiTypes(
        direction === 'output' ? sup : member,
        direction === 'output' ? member : sup,
        { direction, path: typePath, breaking: memberBreaking, additive: memberAdditive, baseTypedefs, currTypedefs, seenPairs }
      );
      if (memberBreaking.length > 0) {
        breaking.push({
          surface: 'esmApi',
          path: typePath,
          reason:
            direction === 'output'
              ? `return type widened with incompatible union member ${formatTypeSummary(member)}`
              : `parameter type no longer accepts baseline union member ${formatTypeSummary(member)}`,
        });
      } else if (memberAdditive.length > 0) {
        additive.push(...memberAdditive);
      }
    }
    return;
  }

  if (sup.kind === 'union' && Array.isArray(sup.members)) {
    /** @type {AdditiveFinding[] | null} */
    let matchedAdditive = null;
    const matched = sup.members.some((member) => {
      /** @type {BreakingFinding[]} */
      const probeBreaking = [];
      /** @type {AdditiveFinding[]} */
      const probeAdditive = [];
      compareApiTypes(
        direction === 'output' ? member : sub,
        direction === 'output' ? sub : member,
        { direction, path: typePath, breaking: probeBreaking, additive: probeAdditive, baseTypedefs, currTypedefs, seenPairs }
      );
      if (probeBreaking.length === 0) {
        matchedAdditive = probeAdditive;
        return true;
      }
      return false;
    });
    if (matched && matchedAdditive) {
      additive.push(...matchedAdditive);
    }
    if (!matched) {
      breaking.push({
        surface: 'esmApi',
        path: typePath,
        reason:
          direction === 'output'
            ? `return type ${formatTypeSummary(curr)} is not assignable to baseline ${formatTypeSummary(base)}`
            : `baseline parameter type ${formatTypeSummary(base)} is not assignable to ${formatTypeSummary(curr)}`,
      });
    }
    return;
  }

  // Literals assignable to their primitive type
  if (sub.kind === 'literal' && sup.kind === 'primitive') {
    if (typeof sub.value === sup.name) return;
  }
  if (sub.kind === 'literal' && sup.kind === 'literal' && sub.value === sup.value) {
    return;
  }

  // Arrays (preserving mutability: `T[] <: readonly T[]`, but `readonly T[] </: T[]`)
  if (base.kind === 'array' && curr.kind === 'array') {
    if (sub.readonly && !sup.readonly) {
      breaking.push({
        surface: 'esmApi',
        path: typePath,
        reason:
          direction === 'output'
            ? 'mutable array return type changed to readonly array'
            : 'readonly array parameter narrowed to mutable array',
      });
    }
    compareApiTypes(base.element, curr.element, {
      direction,
      path: `${typePath}[]`,
      breaking,
      additive,
      baseTypedefs,
      currTypedefs,
      seenPairs,
    });
    return;
  }

  // Generic wrappers (`Promise<T>`, `ApiResult<T>`, `Record<K, V>`)
  if (base.kind === 'generic' && curr.kind === 'generic' && base.name === curr.name && base.args.length === curr.args.length) {
    for (let i = 0; i < base.args.length; i++) {
      compareApiTypes(base.args[i], curr.args[i], {
        direction,
        path: `${typePath}<${i}>`,
        breaking,
        additive,
        baseTypedefs,
        currTypedefs,
        seenPairs,
      });
    }
    return;
  }

  // Object literals & intersections (`ApiCallOptions & { ... }`)
  const baseShape = decomposeObjectShape(base);
  const currShape = decomposeObjectShape(curr);
  if (baseShape && currShape) {
    // Expand any base-ref intersections that exist in typedefs so properties inside them (e.g. `ApiCallOptions`) are also checked
    /** @param {Set<string>} refs @param {Record<string, { optional: boolean, readonly?: boolean, type: TypeNode }>} targetProps @param {Record<string, { type: string | TypeNode }> | undefined} td */
    const mergeTypedefBases = (refs, targetProps, td) => {
      /** @type {Set<string>} */
      const remaining = new Set();
      for (const refName of refs) {
        if (td && Object.prototype.hasOwnProperty.call(td, refName)) {
          const defNode = typeof td[refName].type === 'string' ? parseTypeExpr(/** @type {string} */ (td[refName].type)) : td[refName].type;
          const expanded = decomposeObjectShape(defNode);
          if (expanded) {
            for (const [k, v] of Object.entries(expanded.properties)) {
              if (!Object.prototype.hasOwnProperty.call(targetProps, k)) targetProps[k] = v;
            }
            for (const innerBase of expanded.bases) remaining.add(innerBase);
            continue;
          }
        }
        remaining.add(refName);
      }
      return remaining;
    };
    const baseRemainingRefs = mergeTypedefBases(baseShape.bases, baseShape.properties, baseTypedefs);
    const currRemainingRefs = mergeTypedefBases(currShape.bases, currShape.properties, currTypedefs);

    for (const baseRef of baseRemainingRefs) {
      if (!currRemainingRefs.has(baseRef)) {
        breaking.push({
          surface: 'esmApi',
          path: typePath,
          reason: `removed base type "${baseRef}" from ${direction === 'input' ? 'parameter' : 'return'} type`,
        });
      }
    }
    for (const currRef of currRemainingRefs) {
      if (!baseRemainingRefs.has(currRef) && direction === 'input') {
        breaking.push({
          surface: 'esmApi',
          path: typePath,
          reason: `added required base type intersection "${currRef}" to parameter type`,
        });
      }
    }
    for (const propName of Object.keys(baseShape.properties).sort()) {
      const propPath = `${typePath}.${propName}`;
      if (!Object.prototype.hasOwnProperty.call(currShape.properties, propName)) {
        breaking.push({
          surface: 'esmApi',
          path: propPath,
          reason:
            direction === 'input'
              ? `option/parameter property "${propName}" was removed`
              : `return data property "${propName}" was removed`,
        });
        continue;
      }
      const bProp = baseShape.properties[propName];
      const cProp = currShape.properties[propName];
      if (direction === 'output' && !bProp.optional && cProp.optional) {
        breaking.push({ surface: 'esmApi', path: propPath, reason: `required return property "${propName}" became optional` });
      }
      if (direction === 'input' && bProp.optional && !cProp.optional) {
        breaking.push({ surface: 'esmApi', path: propPath, reason: `optional option property "${propName}" became required` });
      }
      if (direction === 'output' && !bProp.readonly && cProp.readonly) {
        breaking.push({ surface: 'esmApi', path: propPath, reason: `mutable return property "${propName}" became readonly` });
      }
      if (direction === 'input' && bProp.readonly && !cProp.readonly) {
        breaking.push({ surface: 'esmApi', path: propPath, reason: `readonly parameter property "${propName}" became mutable` });
      }
      compareApiTypes(bProp.type, cProp.type, {
        direction,
        path: propPath,
        breaking,
        additive,
        baseTypedefs,
        currTypedefs,
        seenPairs,
      });
    }
    for (const propName of Object.keys(currShape.properties).sort()) {
      if (Object.prototype.hasOwnProperty.call(baseShape.properties, propName)) continue;
      const propPath = `${typePath}.${propName}`;
      const cProp = currShape.properties[propName];
      if (direction === 'input' && !cProp.optional) {
        breaking.push({ surface: 'esmApi', path: propPath, reason: `new required option property "${propName}" added` });
      } else {
        additive.push({
          surface: 'esmApi',
          path: propPath,
          detail: direction === 'input' ? `added optional option "${propName}"` : `added return property "${propName}"`,
        });
      }
    }
    return;
  }

  breaking.push({
    surface: 'esmApi',
    path: typePath,
    reason:
      direction === 'output'
        ? `return type changed incompatibly from ${formatTypeSummary(base)} to ${formatTypeSummary(curr)}`
        : `parameter type changed incompatibly from ${formatTypeSummary(base)} to ${formatTypeSummary(curr)}`,
  });
}

/**
 * Human-readable one-line summary of a TypeNode for diagnostics.
 *
 * @param {TypeNode} node
 * @returns {string}
 */
function formatTypeSummary(node) {
  if (!node || typeof node !== 'object') return 'unknown';
  if (node.kind === 'primitive' || node.kind === 'ref') return String(node.name);
  if (node.kind === 'literal') return JSON.stringify(node.value);
  if (node.kind === 'array') return `${formatTypeSummary(node.element)}[]`;
  if (node.kind === 'union') return node.members.map(formatTypeSummary).join(' | ');
  if (node.kind === 'intersection') return node.members.map(formatTypeSummary).join(' & ');
  if (node.kind === 'generic') return `${node.name}<${node.args.map(formatTypeSummary).join(', ')}>`;
  if (node.kind === 'object') return `{ ${Object.keys(node.properties || {}).join(', ')} }`;
  return String(node.kind);
}

// ── Top-level snapshot comparator ───────────────────────────────────────────

/**
 * Compare a frozen baseline snapshot against the current snapshot under semver rules.
 *
 * @param {Record<string, any>} baseline
 * @param {Record<string, any>} current
 * @returns {{
 *   ok: boolean,
 *   skipped: boolean,
 *   skipReason: string | null,
 *   baselineVersion: string,
 *   currentVersion: string,
 *   breaking: BreakingFinding[],
 *   additive: AdditiveFinding[],
 * }}
 */
export function compareContractSnapshots(baseline, current) {
  /** @type {BreakingFinding[]} */
  const breaking = [];
  /** @type {AdditiveFinding[]} */
  const additive = [];

  const baseVer = parseSemver(baseline?.version);
  const currVer = parseSemver(current?.version);
  if (!baseVer || !currVer) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      baselineVersion: String(baseline?.version ?? ''),
      currentVersion: String(current?.version ?? ''),
      breaking: [{ surface: 'baseline', path: 'version', reason: 'invalid semver in baseline or current snapshot' }],
      additive: [],
    };
  }

  if (currVer.major > baseVer.major) {
    return {
      ok: true,
      skipped: true,
      skipReason: `major version bumped (${baseVer.major}.x -> ${currVer.major}.x); prior-major baseline is informational`,
      baselineVersion: baseVer.raw,
      currentVersion: currVer.raw,
      breaking: [],
      additive: [],
    };
  }

  if (currVer.major < baseVer.major) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      baselineVersion: baseVer.raw,
      currentVersion: currVer.raw,
      breaking: [
        {
          surface: 'baseline',
          path: 'major',
          reason: `current major (${currVer.major}) is lower than frozen baseline major (${baseVer.major})`,
        },
      ],
      additive: [],
    };
  }

  compareCliJsonSurface(baseline.cliJson || {}, current.cliJson || {}, breaking, additive);
  compareMcpToolsSurface(baseline.mcpTools || {}, current.mcpTools || {}, breaking, additive, baseVer.raw);
  compareEsmApiSurface(baseline.esmApi || {}, current.esmApi || {}, breaking, additive);

  return {
    ok: breaking.length === 0,
    skipped: false,
    skipReason: null,
    baselineVersion: baseVer.raw,
    currentVersion: currVer.raw,
    breaking,
    additive,
  };
}

/**
 * @param {Record<string, any>} base
 * @param {Record<string, any>} curr
 * @param {BreakingFinding[]} breaking
 * @param {AdditiveFinding[]} additive
 */
function compareCliJsonSurface(base, curr, breaking, additive) {
  if (base.schemaVersion !== curr.schemaVersion) {
    breaking.push({
      surface: 'cliJson',
      path: 'cliJson.schemaVersion',
      reason: `JSON_SCHEMA_VERSION changed from ${base.schemaVersion} to ${curr.schemaVersion} within the same major version`,
    });
  }

  const baseCmds = base.commands || {};
  const currCmds = curr.commands || {};
  for (const cmdName of Object.keys(baseCmds).sort()) {
    const baseCmd = baseCmds[cmdName];
    const currCmd = currCmds[cmdName];
    if (!currCmd) {
      breaking.push({ surface: 'cliJson', path: `cliJson.${cmdName}`, reason: `CLI --json command "${cmdName}" was removed` });
      continue;
    }
    if (baseCmd.schemaVersion !== currCmd.schemaVersion) {
      breaking.push({
        surface: 'cliJson',
        path: `cliJson.${cmdName}.schemaVersion`,
        reason: `command schemaVersion changed from ${baseCmd.schemaVersion} to ${currCmd.schemaVersion}`,
      });
    }
    if (baseCmd.versionedField === true && currCmd.versionedField !== true) {
      breaking.push({
        surface: 'cliJson',
        path: `cliJson.${cmdName}.versionedField`,
        reason: 'versionedField changed from true to false',
      });
    }
    const baseRoots = new Set(String(baseCmd.rootType || '').split('|').filter(Boolean));
    const currRoots = new Set(String(currCmd.rootType || '').split('|').filter(Boolean));
    for (const root of baseRoots) {
      if (!currRoots.has(root)) {
        breaking.push({
          surface: 'cliJson',
          path: `cliJson.${cmdName}.rootType`,
          reason: `rootType "${baseCmd.rootType}" changed to "${currCmd.rootType}" (dropped "${root}")`,
        });
      }
    }
    const currAliases = new Set(Array.isArray(currCmd.aliases) ? currCmd.aliases : []);
    for (const alias of Array.isArray(baseCmd.aliases) ? baseCmd.aliases : []) {
      if (!currAliases.has(alias)) {
        breaking.push({
          surface: 'cliJson',
          path: `cliJson.${cmdName}.aliases`,
          reason: `CLI --json alias "${alias}" was removed`,
        });
      }
    }
    const baseAliases = new Set(Array.isArray(baseCmd.aliases) ? baseCmd.aliases : []);
    for (const alias of currAliases) {
      if (!baseAliases.has(alias)) {
        additive.push({ surface: 'cliJson', path: `cliJson.${cmdName}.aliases`, detail: `added alias "${alias}"` });
      }
    }

    const baseVariants = baseCmd.variants || {};
    const currVariants = currCmd.variants || {};
    for (const variantName of Object.keys(baseVariants).sort()) {
      const variantPath = `cliJson.${cmdName}.variants.${variantName}`;
      if (!Object.prototype.hasOwnProperty.call(currVariants, variantName)) {
        breaking.push({ surface: 'cliJson', path: variantPath, reason: `variant "${variantName}" was removed` });
        continue;
      }
      compareJsonSchemaCompatibility(baseVariants[variantName], currVariants[variantName], {
        direction: 'output',
        surface: 'cliJson',
        path: variantPath,
        breaking,
        additive,
      });
    }
    for (const variantName of Object.keys(currVariants).sort()) {
      if (!Object.prototype.hasOwnProperty.call(baseVariants, variantName)) {
        additive.push({ surface: 'cliJson', path: `cliJson.${cmdName}.variants.${variantName}`, detail: `added variant "${variantName}"` });
      }
    }
  }

  for (const cmdName of Object.keys(currCmds).sort()) {
    if (!Object.prototype.hasOwnProperty.call(baseCmds, cmdName)) {
      additive.push({ surface: 'cliJson', path: `cliJson.${cmdName}`, detail: `added CLI --json command "${cmdName}"` });
    }
  }
}

/**
 * @param {Record<string, any>} base
 * @param {Record<string, any>} curr
 * @param {BreakingFinding[]} breaking
 * @param {AdditiveFinding[]} additive
 * @param {string} baselineVersion
 */
function compareMcpToolsSurface(base, curr, breaking, additive, baselineVersion) {
  const baseTools = base.tools || {};
  const currTools = curr.tools || {};
  for (const toolName of Object.keys(baseTools).sort()) {
    const baseTool = baseTools[toolName];
    const currTool = currTools[toolName];
    if (!currTool) {
      breaking.push({ surface: 'mcpTools', path: `mcpTools.${toolName}`, reason: `MCP tool "${toolName}" was removed` });
      continue;
    }
    if (baseTool.writeTool === false && currTool.writeTool === true) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.writeTool`,
        reason: 'read-only MCP tool was moved behind --allow-write',
      });
    }
    if (baseTool.sessionTool !== true && currTool.sessionTool === true) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.sessionTool`,
        reason: 'MCP tool was restricted behind active troubleshooting session gating',
      });
    }
    // Apply MCP ToolAnnotations specification defaults when a hint is absent
    const baseReadOnly = baseTool.annotations?.readOnlyHint ?? false;
    const currReadOnly = currTool.annotations?.readOnlyHint ?? false;
    const baseDestructive = baseTool.annotations?.destructiveHint ?? true;
    const currDestructive = currTool.annotations?.destructiveHint ?? true;
    const baseIdempotent = baseTool.annotations?.idempotentHint ?? false;
    const currIdempotent = currTool.annotations?.idempotentHint ?? false;
    const baseOpenWorld = baseTool.annotations?.openWorldHint ?? true;
    const currOpenWorld = currTool.annotations?.openWorldHint ?? true;

    if (baseReadOnly === true && currReadOnly !== true) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.annotations.readOnlyHint`,
        reason: 'readOnlyHint changed from true to false',
      });
    }
    // v2.15.0 already pruned old snapshots. #1269 corrected its misleading
    // hint without changing retention. Keep the historical snapshot intact.
    const correctedRetentionHint =
      baselineVersion === '2.15.0' && toolName === 'hm_backup_create' &&
      baseTool.writeTool === true && currTool.writeTool === true &&
      baseReadOnly === false && currReadOnly === false && currTool.annotations?.destructiveHint === true;
    if (baseDestructive === false && currDestructive === true && !correctedRetentionHint) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.annotations.destructiveHint`,
        reason: 'destructiveHint changed from false to true',
      });
    }
    if (baseIdempotent === true && currIdempotent !== true) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.annotations.idempotentHint`,
        reason: 'idempotentHint changed from true to false (withdrew retry safety)',
      });
    }
    if (baseOpenWorld === false && currOpenWorld === true) {
      breaking.push({
        surface: 'mcpTools',
        path: `mcpTools.${toolName}.annotations.openWorldHint`,
        reason: 'openWorldHint changed from false to true (introduced external access)',
      });
    }

    compareJsonSchemaCompatibility(baseTool.inputSchema || {}, currTool.inputSchema || {}, {
      direction: 'input',
      surface: 'mcpTools',
      path: `mcpTools.${toolName}.inputSchema`,
      breaking,
      additive,
    });

    const baseOut = baseTool.outputVariants || {};
    const currOut = currTool.outputVariants || {};
    for (const variantName of Object.keys(baseOut).sort()) {
      const variantPath = `mcpTools.${toolName}.outputVariants.${variantName}`;
      if (!Object.prototype.hasOwnProperty.call(currOut, variantName)) {
        breaking.push({ surface: 'mcpTools', path: variantPath, reason: `output variant "${variantName}" was removed` });
        continue;
      }
      compareJsonSchemaCompatibility(baseOut[variantName], currOut[variantName], {
        direction: 'output',
        surface: 'mcpTools',
        path: variantPath,
        breaking,
        additive,
      });
    }
    for (const variantName of Object.keys(currOut).sort()) {
      if (!Object.prototype.hasOwnProperty.call(baseOut, variantName)) {
        additive.push({
          surface: 'mcpTools',
          path: `mcpTools.${toolName}.outputVariants.${variantName}`,
          detail: `added MCP output variant "${variantName}"`,
        });
      }
    }
  }

  for (const toolName of Object.keys(currTools).sort()) {
    if (!Object.prototype.hasOwnProperty.call(baseTools, toolName)) {
      additive.push({ surface: 'mcpTools', path: `mcpTools.${toolName}`, detail: `added MCP tool "${toolName}"` });
    }
  }
}

/**
 * @param {Record<string, any>} base
 * @param {Record<string, any>} curr
 * @param {BreakingFinding[]} breaking
 * @param {AdditiveFinding[]} additive
 */
function compareEsmApiSurface(base, curr, breaking, additive) {
  const baseExports = isPlainObject(base.packageExports) ? base.packageExports : {};
  const currExports = isPlainObject(curr.packageExports) ? curr.packageExports : {};
  const baseMods = isPlainObject(base.modules) ? base.modules : {};
  const currMods = isPlainObject(curr.modules) ? curr.modules : {};
  const baseDecls = isPlainObject(base.declarations) ? base.declarations : {};
  const currDecls = isPlainObject(curr.declarations) ? curr.declarations : {};
  const baseTypedefs = isPlainObject(base.typedefs) ? base.typedefs : {};
  const currTypedefs = isPlainObject(curr.typedefs) ? curr.typedefs : {};

  /**
   * Compare all exported symbols of one resolved module pair.
   *
   * @param {string} label
   * @param {Record<string, any>} baseSyms
   * @param {Record<string, any>} currSyms
   */
  const compareSymbolMap = (label, baseSyms, currSyms) => {
    for (const symName of Object.keys(baseSyms).sort()) {
      const symPath = `${label}#${symName}`;
      const baseSym = baseSyms[symName];
      const currSym = currSyms[symName];
      if (!currSym) {
        breaking.push({ surface: 'esmApi', path: symPath, reason: `exported symbol "${symName}" was removed` });
        continue;
      }
      if (baseSym.kind !== currSym.kind) {
        breaking.push({
          surface: 'esmApi',
          path: symPath,
          reason: `export kind changed from "${baseSym.kind}" to "${currSym.kind}"`,
        });
        continue;
      }

      if (baseSym.kind === 'const') {
        if (baseSym.valueType !== currSym.valueType) {
          breaking.push({
            surface: 'esmApi',
            path: symPath,
            reason: `constant type changed from "${baseSym.valueType}" to "${currSym.valueType}"`,
          });
        } else if (
          Object.prototype.hasOwnProperty.call(baseSym, 'literalValue') &&
          currSym.literalValue !== baseSym.literalValue
        ) {
          breaking.push({
            surface: 'esmApi',
            path: symPath,
            reason: `constant value changed from ${JSON.stringify(baseSym.literalValue)} to ${JSON.stringify(currSym.literalValue)}`,
          });
        }
        if (baseSym.type && currSym.type) {
          compareApiTypes(baseSym.type, currSym.type, {
            direction: 'output',
            path: symPath,
            breaking,
            additive,
            baseTypedefs,
            currTypedefs,
          });
        }
        continue;
      }

      // Function checks
      if (Boolean(baseSym.async) !== Boolean(currSym.async)) {
        breaking.push({
          surface: 'esmApi',
          path: symPath,
          reason: `function async modifier changed from ${Boolean(baseSym.async)} to ${Boolean(currSym.async)}`,
        });
      }
      if (currSym.requiredParams > baseSym.requiredParams) {
        breaking.push({
          surface: 'esmApi',
          path: symPath,
          reason: `required positional parameter count increased from ${baseSym.requiredParams} to ${currSym.requiredParams}`,
        });
      }
      const baseParams = Array.isArray(baseSym.params) ? baseSym.params : [];
      const currParams = Array.isArray(currSym.params) ? currSym.params : [];
      if (currParams.length < baseParams.length) {
        breaking.push({
          surface: 'esmApi',
          path: symPath,
          reason: `positional parameter count shrank from ${baseParams.length} to ${currParams.length}`,
        });
      }
      const sharedCount = Math.min(baseParams.length, currParams.length);
      for (let i = 0; i < sharedCount; i++) {
        const bp = baseParams[i];
        const cp = currParams[i];
        const paramPath = `${symPath}(param[${i}]:${bp.name})`;
        if (bp.optional && !cp.optional) {
          breaking.push({ surface: 'esmApi', path: paramPath, reason: `optional parameter "${bp.name}" became required` });
        }
        compareApiTypes(bp.type, cp.type, {
          direction: 'input',
          path: paramPath,
          breaking,
          additive,
          baseTypedefs,
          currTypedefs,
        });
      }
      for (let i = baseParams.length; i < currParams.length; i++) {
        const cp = currParams[i];
        const paramPath = `${symPath}(param[${i}]:${cp.name})`;
        if (!cp.optional) {
          breaking.push({ surface: 'esmApi', path: paramPath, reason: `new required positional parameter "${cp.name}" added` });
        } else {
          additive.push({ surface: 'esmApi', path: paramPath, detail: `added optional parameter "${cp.name}"` });
        }
      }

      if (baseSym.returns && currSym.returns) {
        compareApiTypes(baseSym.returns, currSym.returns, {
          direction: 'output',
          path: `${symPath}:returns`,
          breaking,
          additive,
          baseTypedefs,
          currTypedefs,
        });
      }
    }

    for (const symName of Object.keys(currSyms).sort()) {
      if (!Object.prototype.hasOwnProperty.call(baseSyms, symName)) {
        additive.push({ surface: 'esmApi', path: `${label}#${symName}`, detail: `added exported symbol "${symName}"` });
      }
    }
  };

  /** @type {Set<string>} */
  const comparedBaseMods = new Set();

  // Compare every exported package subpath by resolving its actual Node ESM module & `.d.ts` declaration targets
  for (const subpath of Object.keys(baseExports).sort()) {
    if (!Object.prototype.hasOwnProperty.call(currExports, subpath)) {
      breaking.push({
        surface: 'esmApi',
        path: `package.exports["${subpath}"]`,
        reason: `package export subpath "${subpath}" was removed`,
      });
      continue;
    }
    const baseEntry = baseExports[subpath];
    const currEntry = currExports[subpath];
    if (isPlainObject(baseEntry)) {
      for (const cond of Object.keys(baseEntry).sort()) {
        if (!isPlainObject(currEntry) || !Object.prototype.hasOwnProperty.call(currEntry, cond)) {
          breaking.push({
            surface: 'esmApi',
            path: `package.exports["${subpath}"].${cond}`,
            reason: `package export condition "${cond}" was removed`,
          });
        }
      }
    }
    const baseTarget = resolveExportEntryTarget(baseEntry);
    const currTarget = resolveExportEntryTarget(currEntry);
    if (!baseTarget || !isPlainObject(baseMods[baseTarget])) {
      breaking.push({
        surface: 'esmApi',
        path: `package.exports["${subpath}"]`,
        reason: `baseline export target "${baseTarget || '(invalid)'}" is missing from baseline modules`,
      });
      continue;
    }
    comparedBaseMods.add(baseTarget);
    if (!currTarget || !isPlainObject(currMods[currTarget])) {
      breaking.push({
        surface: 'esmApi',
        path: `package.exports["${subpath}"]`,
        reason: `current export target "${currTarget || '(invalid)'}" does not resolve to an extracted module`,
      });
      continue;
    }
    const label = baseTarget === currTarget ? baseTarget : `exports["${subpath}"](${currTarget})`;
    compareSymbolMap(label, baseMods[baseTarget], currMods[currTarget]);

    // Verify TypeScript declaration target (`types`) exposes every previously declared symbol
    const baseTypesTarget = resolveExportTypesTarget(baseEntry);
    const currTypesTarget = resolveExportTypesTarget(currEntry);
    if (baseTypesTarget) {
      if (!currTypesTarget) {
        breaking.push({
          surface: 'esmApi',
          path: `package.exports["${subpath}"].types`,
          reason: 'TypeScript declaration target was removed',
        });
      } else if (Array.isArray(baseDecls[baseTypesTarget])) {
        const currDeclList = currDecls[currTypesTarget];
        if (!Array.isArray(currDeclList)) {
          breaking.push({
            surface: 'esmApi',
            path: `package.exports["${subpath}"].types`,
            reason: `TypeScript declaration target "${currTypesTarget}" has no extracted declarations`,
          });
        } else {
          const currDeclSet = new Set(currDeclList);
          for (const declSym of baseDecls[baseTypesTarget]) {
            if (!currDeclSet.has(declSym)) {
              breaking.push({
                surface: 'esmApi',
                path: `package.exports["${subpath}"].types#${declSym}`,
                reason: `declared symbol "${declSym}" is missing from "${currTypesTarget}"`,
              });
            }
          }
        }
      } else if (baseTypesTarget !== currTypesTarget) {
        breaking.push({
          surface: 'esmApi',
          path: `package.exports["${subpath}"].types`,
          reason: `unchecked declaration target changed from "${baseTypesTarget}" to "${currTypesTarget}"`,
        });
      }
    }
  }
  for (const subpath of Object.keys(currExports).sort()) {
    if (!Object.prototype.hasOwnProperty.call(baseExports, subpath)) {
      additive.push({ surface: 'esmApi', path: `package.exports["${subpath}"]`, detail: `added package export "${subpath}"` });
    }
  }

  // Also compare any baseline module not already covered via `packageExports`
  for (const modName of Object.keys(baseMods).sort()) {
    if (comparedBaseMods.has(modName)) continue;
    const currSyms = currMods[modName];
    if (!isPlainObject(currSyms)) {
      breaking.push({ surface: 'esmApi', path: modName, reason: `exported module "${modName}" was removed` });
      continue;
    }
    compareSymbolMap(modName, baseMods[modName], currSyms);
  }

  // Track newly added/removed referenced typedef names (structural field compatibility is checked at every API call site above)
  for (const typeName of Object.keys(baseTypedefs).sort()) {
    const typePath = `src/types.js#${typeName}`;
    const baseDef = baseTypedefs[typeName];
    const currDef = currTypedefs[typeName];
    if (!currDef) {
      breaking.push({ surface: 'esmApi', path: typePath, reason: `referenced public typedef "${typeName}" was removed` });
      continue;
    }
    const baseTmpl = Array.isArray(baseDef.template) ? baseDef.template : [];
    const currTmpl = Array.isArray(currDef.template) ? currDef.template : [];
    if (baseTmpl.length !== currTmpl.length || baseTmpl.some((t, i) => t !== currTmpl[i])) {
      breaking.push({
        surface: 'esmApi',
        path: typePath,
        reason: `typedef generic parameters changed from <${baseTmpl.join(', ')}> to <${currTmpl.join(', ')}>`,
      });
    }
  }
  for (const typeName of Object.keys(currTypedefs).sort()) {
    if (!Object.prototype.hasOwnProperty.call(baseTypedefs, typeName)) {
      additive.push({ surface: 'esmApi', path: `src/types.js#${typeName}`, detail: `added public typedef "${typeName}"` });
    }
  }
}

// ── Frozen baseline directory loader ────────────────────────────────────────

/**
 * Recursively verify that a JSON Schema node and all of its nested schema children are plain objects.
 *
 * @param {unknown} node
 * @param {string} schemaPath
 * @param {string[]} errs
 */
function validateJsonSchemaNode(node, schemaPath, errs) {
  if (!isPlainObject(node)) {
    errs.push(`${schemaPath}: schema node must be a plain object`);
    return;
  }
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      errs.push(`${schemaPath}.properties: must be a plain object`);
    } else {
      for (const [k, v] of Object.entries(node.properties)) {
        validateJsonSchemaNode(v, `${schemaPath}.properties.${k}`, errs);
      }
    }
  }
  if (node.items !== undefined) {
    validateJsonSchemaNode(node.items, `${schemaPath}.items`, errs);
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    validateJsonSchemaNode(node.additionalProperties, `${schemaPath}.additionalProperties`, errs);
  }
  for (const combinator of ['oneOf', 'anyOf']) {
    if (node[combinator] !== undefined) {
      if (!Array.isArray(node[combinator])) {
        errs.push(`${schemaPath}.${combinator}: must be an array`);
      } else {
        for (let i = 0; i < node[combinator].length; i++) {
          validateJsonSchemaNode(node[combinator][i], `${schemaPath}.${combinator}[${i}]`, errs);
        }
      }
    }
  }
}

/**
 * Validate the structural integrity of a parsed baseline snapshot so corrupted sections
 * (e.g. `esmApi.modules: []` or `variants.default: null`) fail closed instead of silently skipping checks.
 *
 * @param {string} file
 * @param {Record<string, any>} parsed
 * @returns {string[]}
 */
function validateBaselineStructure(file, parsed) {
  /** @type {string[]} */
  const errs = [];
  if (!isPlainObject(parsed.cliJson) || !Number.isInteger(parsed.cliJson.schemaVersion) || !isPlainObject(parsed.cliJson.commands)) {
    errs.push(`${file}: invalid cliJson section (expected { schemaVersion: int, commands: object })`);
  } else {
    for (const [cmd, entry] of Object.entries(parsed.cliJson.commands)) {
      if (!isPlainObject(entry) || !isPlainObject(entry.variants)) {
        errs.push(`${file}: cliJson.commands.${cmd} must be an object with a variants map`);
        break;
      }
      for (const [variant, schema] of Object.entries(entry.variants)) {
        validateJsonSchemaNode(schema, `${file}: cliJson.commands.${cmd}.variants.${variant}`, errs);
      }
    }
  }

  if (!isPlainObject(parsed.mcpTools) || !isPlainObject(parsed.mcpTools.tools)) {
    errs.push(`${file}: invalid mcpTools section (expected { tools: object })`);
  } else {
    for (const [tool, entry] of Object.entries(parsed.mcpTools.tools)) {
      if (!isPlainObject(entry) || !isPlainObject(entry.inputSchema) || !isPlainObject(entry.outputVariants)) {
        errs.push(`${file}: mcpTools.tools.${tool} must be an object with inputSchema and outputVariants maps`);
        break;
      }
      validateJsonSchemaNode(entry.inputSchema, `${file}: mcpTools.tools.${tool}.inputSchema`, errs);
      for (const [variant, schema] of Object.entries(entry.outputVariants)) {
        validateJsonSchemaNode(schema, `${file}: mcpTools.tools.${tool}.outputVariants.${variant}`, errs);
      }
    }
  }

  if (!isPlainObject(parsed.esmApi) || !isPlainObject(parsed.esmApi.packageExports) || !isPlainObject(parsed.esmApi.modules)) {
    errs.push(`${file}: invalid esmApi section (expected { packageExports: object, modules: object })`);
  } else {
    const validSymbolKinds = new Set(['function', 'const', 'class', 'value']);
    for (const [mod, syms] of Object.entries(parsed.esmApi.modules)) {
      if (!isPlainObject(syms)) {
        errs.push(`${file}: esmApi.modules["${mod}"] must be a plain object`);
        break;
      }
      for (const [symName, sym] of Object.entries(syms)) {
        const symPath = `${file}: esmApi.modules["${mod}"].${symName}`;
        if (!isPlainObject(sym) || typeof sym.kind !== 'string' || !validSymbolKinds.has(sym.kind)) {
          errs.push(`${symPath} must be an object with valid "kind" (function|const|class|value)`);
          break;
        }
        if (sym.kind === 'function') {
          if (!Array.isArray(sym.params)) {
            errs.push(`${symPath}.params must be an array`);
            break;
          }
          for (let i = 0; i < sym.params.length; i++) {
            const p = sym.params[i];
            if (!isPlainObject(p) || typeof p.name !== 'string' || typeof p.type !== 'string') {
              errs.push(`${symPath}.params[${i}] must be an object with string "name" and "type"`);
              break;
            }
          }
          if (sym.returns !== undefined && sym.returns !== null && typeof sym.returns !== 'string') {
            errs.push(`${symPath}.returns must be a string or null`);
            break;
          }
        } else {
          if (sym.type !== undefined && sym.type !== null && typeof sym.type !== 'string') {
            errs.push(`${symPath}.type must be a string or null`);
            break;
          }
          if (sym.valueType !== undefined && sym.valueType !== null && typeof sym.valueType !== 'string') {
            errs.push(`${symPath}.valueType must be a string or null`);
            break;
          }
        }
      }
    }
    if (parsed.esmApi.declarations !== undefined) {
      if (!isPlainObject(parsed.esmApi.declarations)) {
        errs.push(`${file}: esmApi.declarations must be a plain object when present`);
      } else {
        for (const [dts, syms] of Object.entries(parsed.esmApi.declarations)) {
          if (!Array.isArray(syms) || syms.some((s) => typeof s !== 'string')) {
            errs.push(`${file}: esmApi.declarations["${dts}"] must be a string array`);
            break;
          }
        }
      }
    }
    if (parsed.esmApi.typedefs !== undefined) {
      if (!isPlainObject(parsed.esmApi.typedefs)) {
        errs.push(`${file}: esmApi.typedefs must be a plain object when present`);
      } else {
        for (const [name, def] of Object.entries(parsed.esmApi.typedefs)) {
          if (!isPlainObject(def) || typeof def.type !== 'string') {
            errs.push(`${file}: esmApi.typedefs.${name} must be an object with string "type"`);
            break;
          }
          if (def.template !== undefined && (!Array.isArray(def.template) || def.template.some((t) => typeof t !== 'string'))) {
            errs.push(`${file}: esmApi.typedefs.${name}.template must be a string array when present`);
            break;
          }
        }
      }
    }
  }
  return errs;
}

/**
 * Load and validate all frozen `v<semver>.json` contract baselines from `baselinesDir`.
 *
 * @param {string} baselinesDir
 * @returns {{ ok: boolean, baselines: Array<{ file: string, semver: ParsedSemver, snapshot: Record<string, any> }>, errors: string[] }}
 */
export function loadContractBaselines(baselinesDir) {
  /** @type {string[]} */
  const errors = [];
  /** @type {Array<{ file: string, semver: ParsedSemver, snapshot: Record<string, any> }>} */
  const baselines = [];

  if (!fs.existsSync(baselinesDir)) {
    return { ok: false, baselines: [], errors: [`Baselines directory not found: ${baselinesDir}`] };
  }

  const entries = fs.readdirSync(baselinesDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const match = SNAPSHOT_FILE_RE.exec(entry.name);
    if (!match) {
      errors.push(`Invalid baseline filename "${entry.name}" (expected v<major>.<minor>.<patch>.json)`);
      continue;
    }
    const fileSemver = parseSemver(match[1]);
    if (!fileSemver) {
      errors.push(`Invalid semver in baseline filename "${entry.name}"`);
      continue;
    }
    const absPath = path.join(baselinesDir, entry.name);
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    } catch (err) {
      errors.push(`${entry.name}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`${entry.name}: snapshot root must be a JSON object`);
      continue;
    }
    if (parsed.snapshotSchemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
      errors.push(
        `${entry.name}: unsupported snapshotSchemaVersion ${JSON.stringify(parsed.snapshotSchemaVersion)} (expected ${SNAPSHOT_SCHEMA_VERSION})`
      );
      continue;
    }
    if (parsed.version !== fileSemver.raw) {
      errors.push(`${entry.name}: snapshot version "${parsed.version}" does not match filename "${fileSemver.raw}"`);
      continue;
    }
    if (parsed.major !== fileSemver.major) {
      errors.push(`${entry.name}: snapshot major (${parsed.major}) does not match version major (${fileSemver.major})`);
      continue;
    }
    const structErrors = validateBaselineStructure(entry.name, parsed);
    if (structErrors.length > 0) {
      errors.push(...structErrors);
      continue;
    }
    baselines.push({ file: entry.name, semver: fileSemver, snapshot: parsed });
  }

  baselines.sort((a, b) => compareSemver(a.semver, b.semver));
  if (baselines.length === 0 && errors.length === 0) {
    errors.push(`No frozen contract baseline files (v*.json) found in ${baselinesDir}`);
  }
  return { ok: errors.length === 0, baselines, errors };
}

/**
 * Evaluate the current repository snapshot against every frozen baseline in `baselinesDir`.
 *
 * @param {{ repoRoot: string, baselinesDir?: string, versionOverride?: string }} opts
 */
export async function checkContractBaselines({ repoRoot, baselinesDir, versionOverride }) {
  const dir = baselinesDir || path.join(repoRoot, 'scripts', 'contracts');
  const consistency = await checkLiveSchemaConsistency(repoRoot);
  const loaded = loadContractBaselines(dir);
  const current = await buildContractSnapshot({ repoRoot, versionOverride });

  // #1426 lands before the #1421 package bump. Check the release candidate
  // in addition to v2, only for this checkout's default pre-release check.
  const preview = !versionOverride && !baselinesDir && current.version === '2.18.0' &&
    path.resolve(repoRoot) === path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..') &&
    loaded.baselines.some((b) => b.file === 'v2.15.0.json');
  /** @type {Array<ReturnType<typeof compareContractSnapshots> & { file: string }>} */
  const results = [];
  for (const base of loaded.baselines) {
    const target = preview && base.file === 'v3.0.0.json'
      ? { ...current, version: base.semver.raw, major: base.semver.major }
      : current;
    results.push({ file: base.file, ...compareContractSnapshots(base.snapshot, target) });
  }

  const breakingCount = results.reduce((sum, r) => sum + r.breaking.length, 0);
  const additiveCount = results.reduce((sum, r) => sum + r.additive.length, 0);
  const checkedCount = results.filter((r) => !r.skipped && r.currentVersion === current.version).length;
  const previewCount = results.filter((r) => r.currentVersion !== current.version).length;
  const skippedCount = results.filter((r) => r.skipped).length;

  return {
    ok: consistency.ok && loaded.ok && breakingCount === 0,
    currentVersion: current.version,
    currentMajor: current.major,
    consistencyErrors: consistency.errors,
    baselineLoadErrors: loaded.errors,
    checkedCount,
    previewCount,
    skippedCount,
    breakingCount,
    additiveCount,
    results,
    current,
  };
}
