// Optional project manifest (hm.json) discovery, strict schema validation, and Doctor evaluation (Issue #298)
// Strictly read-only, zero command execution, zero runtime dependencies, prototype-pollution safe.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { ROOT_INSTRUCTIONS } from './doctor/dangling-links.js';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { normalizeFsPath } from './platform.js';
import { missingMcpSyncSpec, readProjectMcpSource } from './sync/mcp-sync.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from './fs-safe.js';
import { readFileBoundedSingleFd } from './diff.js';
import { redactSensitiveOutput } from './redaction.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from './ecosystem/shared.js';
import { countRuleLines, estimateRuleTokens } from './ecosystem/rules.js';

const MANIFEST_FILENAME = 'hm.json';
export const MAX_MANIFEST_BYTES = 128 * 1024; // 128 KiB hard cap
const MAX_WALK_HOPS = 20;
const MAX_HARNESS_ENTRIES = 64;
const MAX_MCP_ENTRIES = 128;
const MAX_INSTRUCTION_ENTRIES = 64;
const MAX_INSTRUCTION_INSPECT_BYTES = 512 * 1024; // 512 KiB fast read cap
const MAX_INSTRUCTION_STREAM_COUNT_BYTES = 4 * 1024 * 1024; // 4 MiB O(1)-memory exact char/line count cap
const STREAM_CHUNK_BYTES = 16 * 1024;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'name',
  'description',
  'harnesses',
  'clis',
  'mcp',
  'requiredMcps',
  'instructions',
  'canonicalInstructions',
  'rules',
  'skills',
]);
const ALLOWED_HARNESS_OBJ_KEYS = new Set(['id', 'minVersion', 'optional']);
const ALLOWED_HARNESS_MAP_VAL_KEYS = new Set(['minVersion', 'optional']);
const ALLOWED_MCP_OBJ_KEYS = new Set(['name', 'scope', 'harness', 'optional']);
const ALLOWED_RULES_KEYS = new Set(['maxChars', 'maxLines', 'maxTokens', 'requireCanonical']);
/** `skills` limits for the #742 progressive-disclosure lint: numeric limit -> inclusive maximum. */
const SKILLS_NUMERIC_LIMITS = Object.freeze({ maxDescriptionChars: 100_000, maxDiscoveryTokens: 2_500_000, maxBodyLines: 100_000 });
const SKILLS_BOOLEAN_KEYS = Object.freeze(['requireCursorGlobs', 'allowStartupSkillImports']);
const VALID_MCP_SCOPES = new Set(['any', 'project', 'user', 'global']);

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const STRICT_SEMVER_RE =
  /^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * @typedef {{
 *   id: string,
 *   minVersion: string | null,
 *   optional: boolean,
 * }} ManifestHarnessReq
 */

/**
 * @typedef {{
 *   name: string,
 *   scope: 'any' | 'project' | 'user' | 'global',
 *   harnesses: string[],
 *   optional: boolean,
 * }} ManifestMcpReq
 */

/**
 * @typedef {{
 *   maxChars: number | null,
 *   maxLines: number | null,
 *   maxTokens: number | null,
 *   requireCanonical: boolean,
 * }} ManifestRulesConfig
 */

/**
 * Partial `skills` limits; unset keys use the lint defaults. A numeric limit of `false` disables its check.
 * @typedef {{
 *   maxDescriptionChars?: number | false,
 *   maxDiscoveryTokens?: number | false,
 *   maxBodyLines?: number | false,
 *   requireCursorGlobs?: boolean,
 *   allowStartupSkillImports?: boolean,
 * }} ManifestSkillsConfig
 */

/**
 * @typedef {{
 *   schemaVersion: number,
 *   name: string | null,
 *   description: string | null,
 *   harnesses: ManifestHarnessReq[],
 *   mcp: ManifestMcpReq[],
 *   instructions: string[],
 *   rules: ManifestRulesConfig,
 *   skills: ManifestSkillsConfig,
 * }} NormalizedProjectManifest
 */

/**
 * @typedef {{
 *   found: boolean,
 *   valid: boolean,
 *   status: 'absent' | 'ok' | 'invalid' | 'escape' | 'unreadable' | 'oversized',
 *   path: string | null,
 *   relPath: string | null,
 *   projectRoot: string | null,
 *   gitRoot: string | null,
 *   sizeBytes: number,
 *   errors: string[],
 *   manifest: NormalizedProjectManifest | null,
 * }} ProjectManifestDiscoveryResult
 */

/**
 * Deterministic short hash for diagnostic keys.
 * @param {string} raw
 * @returns {string}
 */
function hashKey(raw) {
  return crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Fold a relative path key case-insensitively on win32/darwin while preserving case sensitivity on Linux/WSL.
 * @param {string} relPath
 * @param {string} [platform]
 * @returns {string}
 */
function foldPathKey(relPath, platform = process.platform) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  return platform === 'win32' || platform === 'darwin' ? norm.toLowerCase() : norm;
}

/**
 * Redact and bound an untrusted label (e.g. unknown key name) before placing in validation errors.
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function safeErrorToken(raw, maxLen = 48) {
  const redacted = redactSensitiveOutput(String(raw ?? '')).replace(/[\r\n\t]+/g, ' ').trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, maxLen)}...`;
}

/**
 * Redact all validation error strings before storing or returning them.
 * @param {string[]} errors
 * @returns {string[]}
 */
function redactErrorList(errors) {
  return errors.map((msg) => redactSensitiveOutput(String(msg ?? '')));
}

/**
 * Return true when `val` is a plain JSON object (non-null, non-array).
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Strict SemVer 2.0 validator (optional leading `v`).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSemver(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return false;
  return STRICT_SEMVER_RE.test(trimmed);
}

/**
 * Parse semver "major.minor.patch[-prerelease]" for comparison (matches `src/versions.js` `compareSemver`).
 * @param {unknown} ver
 * @returns {{ major: string, minor: string, patch: string, pre: string | null } | null}
 */
function parseSemverLoose(ver) {
  if (!ver || typeof ver !== 'string') return null;
  const clean = ver.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: m[1],
    minor: m[2],
    patch: m[3],
    pre: m[4] || null,
  };
}

/**
 * Compare two all-digit SemVer identifiers exactly: digit count first, then lexical order.
 * `Number` loses precision above 2^53, so `9007199254740993` and `9007199254740992` would compare equal.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
function compareNumericIdentifiers(a, b) {
  const na = a.replace(/^0+(?=\d)/, '');
  const nb = b.replace(/^0+(?=\d)/, '');
  if (na.length !== nb.length) return na.length < nb.length ? -1 : 1;
  if (na === nb) return 0;
  return na < nb ? -1 : 1;
}

/**
 * Compare two SemVer strings: returns -1 if a < b, 0 if equal, 1 if a > b, null if uncomparable.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null}
 */
export function compareSemverSafe(a, b) {
  const pa = parseSemverLoose(a);
  const pb = parseSemverLoose(b);
  if (!pa || !pb) return null;
  for (const part of /** @type {const} */ (['major', 'minor', 'patch'])) {
    const coreDiff = compareNumericIdentifiers(pa[part], pb[part]);
    if (coreDiff !== 0) return coreDiff;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const numDiff = compareNumericIdentifiers(ai, bi);
      if (numDiff !== 0) return numDiff;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

/**
 * Compute line number at character offset.
 * @param {string} text
 * @param {number} offset
 * @returns {number | null}
 */
function lineAtOffset(text, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const limit = Math.min(text.length, offset);
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Sanitize a JSON.parse error message so raw file snippets never leak.
 * @param {unknown} err
 * @param {string} text
 * @returns {{ line: number | null, message: string }}
 */
function sanitizeJsonSyntaxError(err, text) {
  const raw = String(/** @type {any} */ (err)?.message || 'Invalid JSON syntax');
  let line = null;
  const lineM = raw.match(/\bline\s+(\d+)\b/i);
  if (lineM) {
    line = Number(lineM[1]);
  } else {
    const posM = raw.match(/\bposition\s+(\d+)\b/i);
    if (posM) line = lineAtOffset(text, Number(posM[1]));
  }
  let message = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(raw)) {
    message = 'Unexpected end of JSON input';
    if (!line) line = text.split(/\r?\n/).length;
  } else if (/Expected property name/i.test(raw)) {
    message = 'Expected property name or closing brace';
  } else if (/Expected double-quoted property name/i.test(raw)) {
    message = 'Expected double-quoted property name';
  } else if (/Expected ['"]?,['"]? or ['"]?\}['"]?/i.test(raw)) {
    message = "Expected ',' or '}' in object";
  } else if (/Expected ['"]?,['"]? or ['"]?\][\s'"]*/i.test(raw)) {
    message = "Expected ',' or ']' in array";
  } else if (/Expected ['"]?:['"]?/i.test(raw)) {
    message = "Expected ':' after property name";
  } else if (/Unterminated string/i.test(raw)) {
    message = 'Unterminated string literal';
  } else if (/Unexpected token/i.test(raw)) {
    message = 'Unexpected token in JSON';
  }
  return { line, message };
}

/**
 * Recursively scan a parsed value for forbidden prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
 * @param {unknown} val
 * @param {string} jsonPath
 * @param {string[]} errors
 * @param {number} [depth]
 */
function scanForbiddenKeys(val, jsonPath, errors, depth = 0) {
  if (depth > 16 || !val || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      scanForbiddenKeys(val[i], `${jsonPath}[${i}]`, errors, depth + 1);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(val)) {
    if (FORBIDDEN_KEYS.has(key)) {
      errors.push(`Disallowed key "${key}" (prototype-pollution guard) at ${jsonPath}.`);
      continue;
    }
    const safeK = safeErrorToken(key, 32);
    const nextPath = jsonPath === '$' ? safeK : `${jsonPath}.${safeK}`;
    scanForbiddenKeys(/** @type {Record<string, unknown>} */ (val)[key], nextPath, errors, depth + 1);
  }
}

/**
 * Validate and normalize a repo-relative instruction path without echoing untrusted secret values in errors.
 * @param {unknown} raw
 * @param {string} fieldLabel
 * @param {string[]} errors
 * @returns {string | null}
 */
function validateRelativeInstructionPath(raw, fieldLabel, errors) {
  if (typeof raw !== 'string') {
    errors.push(`${fieldLabel} must be a non-empty relative file path string.`);
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260) {
    errors.push(`${fieldLabel} must be a non-empty relative file path (<= 260 chars).`);
    return null;
  }
  if (CTRL_CHAR_RE.test(trimmed)) {
    errors.push(`${fieldLabel} contains disallowed control characters.`);
    return null;
  }
  if (isRemoteOrWslUncPath(trimmed) || path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('~')) {
    errors.push(`${fieldLabel} must be a repository-relative path (absolute, drive-relative, home, or UNC paths are disallowed).`);
    return null;
  }
  const posix = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!posix || posix === '.' || posix === '..') {
    errors.push(`${fieldLabel} is not a valid relative file path.`);
    return null;
  }
  const parts = posix.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) {
    errors.push(`${fieldLabel} must not contain ".." traversal or empty path segments.`);
    return null;
  }
  return posix;
}

/**
 * Record a harness requirement, merging with an earlier declaration of the same ID (`harnesses` + `clis`,
 * or a repeated entry): required wins over optional, and the higher `minVersion` wins.
 * @param {Map<string, ManifestHarnessReq>} targetMap
 * @param {ManifestHarnessReq} req
 */
function mergeHarnessReq(targetMap, req) {
  const prev = targetMap.get(req.id);
  if (!prev) {
    targetMap.set(req.id, req);
    return;
  }
  let minVersion = prev.minVersion;
  if (req.minVersion && (!minVersion || compareSemverSafe(req.minVersion, minVersion) === 1)) {
    minVersion = req.minVersion;
  }
  targetMap.set(req.id, { id: req.id, minVersion, optional: prev.optional && req.optional });
}

/**
 * Validate a `harnesses` or `clis` field (array or map form).
 * @param {unknown} raw
 * @param {string} fieldName
 * @param {string[]} errors
 * @param {Map<string, ManifestHarnessReq>} targetMap
 */
function parseHarnessesField(raw, fieldName, errors, targetMap) {
  if (Array.isArray(raw)) {
    if (raw.length > MAX_HARNESS_ENTRIES) {
      errors.push(`Field "${fieldName}" exceeds maximum of ${MAX_HARNESS_ENTRIES} entries.`);
      return;
    }
    for (let i = 0; i < raw.length; i++) {
      const entry = raw[i];
      const loc = `${fieldName}[${i}]`;
      if (typeof entry === 'string') {
        const id = entry.trim().toLowerCase();
        if (!SAFE_ID_RE.test(id)) {
          errors.push(`${loc} has an invalid harness ID.`);
          continue;
        }
        mergeHarnessReq(targetMap, { id, minVersion: null, optional: false });
      } else if (isPlainObject(entry)) {
        for (const k of Object.keys(entry)) {
          if (!ALLOWED_HARNESS_OBJ_KEYS.has(k)) {
            errors.push(`Unknown property "${safeErrorToken(k)}" at ${loc}.`);
          }
        }
        if (typeof entry.id !== 'string' || !SAFE_ID_RE.test(entry.id.trim())) {
          errors.push(`${loc}.id must be a valid harness ID string.`);
          continue;
        }
        const id = entry.id.trim().toLowerCase();
        let minVersion = null;
        if (entry.minVersion !== undefined && entry.minVersion !== null) {
          if (!isValidSemver(entry.minVersion)) {
            errors.push(`${loc}.minVersion must be a valid SemVer string (e.g. "1.2.0").`);
          } else {
            minVersion = String(entry.minVersion).trim().replace(/^v/i, '');
          }
        }
        let optional = false;
        if (entry.optional !== undefined) {
          if (typeof entry.optional !== 'boolean') {
            errors.push(`${loc}.optional must be a boolean.`);
          } else {
            optional = entry.optional;
          }
        }
        mergeHarnessReq(targetMap, { id, minVersion, optional });
      } else {
        errors.push(`${loc} must be a harness ID string or an object { id, minVersion?, optional? }.`);
      }
    }
    return;
  }

  if (isPlainObject(raw)) {
    const entries = Object.entries(raw);
    if (entries.length > MAX_HARNESS_ENTRIES) {
      errors.push(`Field "${fieldName}" exceeds maximum of ${MAX_HARNESS_ENTRIES} entries.`);
      return;
    }
    for (const [rawId, spec] of entries) {
      const id = rawId.trim().toLowerCase();
      if (!SAFE_ID_RE.test(id)) {
        errors.push(`Invalid harness ID "${safeErrorToken(rawId)}" in "${fieldName}".`);
        continue;
      }
      const loc = `${fieldName}.${id}`;
      if (spec === true || spec === null) {
        mergeHarnessReq(targetMap, { id, minVersion: null, optional: false });
      } else if (spec === false) {
        continue;
      } else if (typeof spec === 'string') {
        if (!isValidSemver(spec)) {
          errors.push(`${loc} must be a valid SemVer string (e.g. "1.2.0").`);
          continue;
        }
        mergeHarnessReq(targetMap, { id, minVersion: spec.trim().replace(/^v/i, ''), optional: false });
      } else if (isPlainObject(spec)) {
        for (const k of Object.keys(spec)) {
          if (!ALLOWED_HARNESS_MAP_VAL_KEYS.has(k)) {
            errors.push(`Unknown property "${safeErrorToken(k)}" at ${loc}.`);
          }
        }
        let minVersion = null;
        if (spec.minVersion !== undefined && spec.minVersion !== null) {
          if (!isValidSemver(spec.minVersion)) {
            errors.push(`${loc}.minVersion must be a valid SemVer string (e.g. "1.2.0").`);
          } else {
            minVersion = String(spec.minVersion).trim().replace(/^v/i, '');
          }
        }
        let optional = false;
        if (spec.optional !== undefined) {
          if (typeof spec.optional !== 'boolean') {
            errors.push(`${loc}.optional must be a boolean.`);
          } else {
            optional = spec.optional;
          }
        }
        mergeHarnessReq(targetMap, { id, minVersion, optional });
      } else {
        errors.push(`${loc} must be a SemVer string, boolean, null, or object { minVersion?, optional? }.`);
      }
    }
    return;
  }

  errors.push(`Field "${fieldName}" must be an array or an object map.`);
}

/**
 * Validate an `mcp` or `requiredMcps` field (array of strings or descriptor objects).
 * @param {unknown} raw
 * @param {string} fieldName
 * @param {string[]} errors
 * @param {ManifestMcpReq[]} targetList
 * @param {Map<string, ManifestMcpReq>} seenKeys
 */
function parseMcpField(raw, fieldName, errors, targetList, seenKeys) {
  if (!Array.isArray(raw)) {
    errors.push(`Field "${fieldName}" must be an array of MCP server names or objects.`);
    return;
  }
  if (raw.length > MAX_MCP_ENTRIES) {
    errors.push(`Field "${fieldName}" exceeds maximum of ${MAX_MCP_ENTRIES} entries.`);
    return;
  }
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const loc = `${fieldName}[${i}]`;
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name || name.length > 128 || CTRL_CHAR_RE.test(name)) {
        errors.push(`${loc} must be a non-empty MCP server name string (<= 128 chars).`);
        continue;
      }
      const dedupKey = `${name.toLowerCase()}|any|`;
      const prev = seenKeys.get(dedupKey);
      // Overlapping declarations (`mcp` + `requiredMcps`): required wins over optional.
      if (prev) prev.optional = false;
      else {
        const req = { name, scope: /** @type {'any'} */ ('any'), harnesses: [], optional: false };
        seenKeys.set(dedupKey, req);
        targetList.push(req);
      }
    } else if (isPlainObject(entry)) {
      for (const k of Object.keys(entry)) {
        if (!ALLOWED_MCP_OBJ_KEYS.has(k)) {
          errors.push(`Unknown property "${safeErrorToken(k)}" at ${loc}.`);
        }
      }
      if (typeof entry.name !== 'string' || !entry.name.trim() || entry.name.trim().length > 128 || CTRL_CHAR_RE.test(entry.name)) {
        errors.push(`${loc}.name must be a non-empty MCP server name string (<= 128 chars).`);
        continue;
      }
      const name = entry.name.trim();
      /** @type {'any' | 'project' | 'user' | 'global'} */
      let scope = 'any';
      if (entry.scope !== undefined && entry.scope !== null) {
        if (typeof entry.scope !== 'string' || !VALID_MCP_SCOPES.has(entry.scope.trim().toLowerCase())) {
          errors.push(`${loc}.scope must be one of: any, project, user, global.`);
        } else {
          scope = /** @type {'any' | 'project' | 'user' | 'global'} */ (entry.scope.trim().toLowerCase());
        }
      }
      /** @type {string[]} */
      const harnesses = [];
      if (entry.harness !== undefined && entry.harness !== null) {
        if (typeof entry.harness === 'string') {
          const hId = entry.harness.trim().toLowerCase();
          if (!SAFE_ID_RE.test(hId)) {
            errors.push(`${loc}.harness must be a valid harness ID string.`);
          } else {
            harnesses.push(hId);
          }
        } else if (Array.isArray(entry.harness)) {
          for (let j = 0; j < entry.harness.length; j++) {
            const hVal = entry.harness[j];
            if (typeof hVal !== 'string' || !SAFE_ID_RE.test(hVal.trim())) {
              errors.push(`${loc}.harness[${j}] must be a valid harness ID string.`);
            } else {
              const hId = hVal.trim().toLowerCase();
              if (!harnesses.includes(hId)) harnesses.push(hId);
            }
          }
        } else {
          errors.push(`${loc}.harness must be a harness ID string or array of harness IDs.`);
        }
      }
      let optional = false;
      if (entry.optional !== undefined) {
        if (typeof entry.optional !== 'boolean') {
          errors.push(`${loc}.optional must be a boolean.`);
        } else {
          optional = entry.optional;
        }
      }
      const dedupKey = `${name.toLowerCase()}|${scope}|${harnesses.slice().sort().join(',')}`;
      const prev = seenKeys.get(dedupKey);
      // Overlapping declarations (`mcp` + `requiredMcps`): required wins over optional.
      if (prev) prev.optional = prev.optional && optional;
      else {
        const req = { name, scope, harnesses, optional };
        seenKeys.set(dedupKey, req);
        targetList.push(req);
      }
    } else {
      errors.push(`${loc} must be an MCP server name string or an object { name, scope?, harness?, optional? }.`);
    }
  }
}

/**
 * Strictly parse and schema-validate raw `hm.json` text (or a pre-parsed object).
 * Strictly read-only: performs zero command execution and rejects prototype-pollution keys.
 *
 * @param {string | Record<string, unknown>} rawTextOrObj
 * @param {{ platform?: string }} [opts]
 * @returns {{ valid: boolean, errors: string[], errorLine: number | null, manifest: NormalizedProjectManifest | null }}
 */
export function validateProjectManifest(rawTextOrObj, opts = {}) {
  const platform = typeof opts?.platform === 'string' ? opts.platform : process.platform;
  /** @type {string[]} */
  const errors = [];
  /** @type {unknown} */
  let parsed = rawTextOrObj;
  let errorLine = null;

  if (typeof rawTextOrObj === 'string') {
    const cleaned = rawTextOrObj.replace(/^\uFEFF/, '');
    if (!cleaned.trim()) {
      return {
        valid: false,
        errors: ['hm.json is empty; expected a JSON object.'],
        errorLine: 1,
        manifest: null,
      };
    }
    try {
      parsed = JSON.parse(cleaned);
    } catch (err) {
      const syn = sanitizeJsonSyntaxError(err, cleaned);
      return {
        valid: false,
        errors: redactErrorList([`Invalid JSON syntax in hm.json: ${syn.message}${syn.line ? ` (line ${syn.line})` : ''}.`]),
        errorLine: syn.line,
        manifest: null,
      };
    }
  }

  if (!isPlainObject(parsed)) {
    return {
      valid: false,
      errors: ['hm.json root value must be a JSON object.'],
      errorLine: 1,
      manifest: null,
    };
  }

  // Prototype-pollution scan across every nested object before validating fields
  scanForbiddenKeys(parsed, '$', errors);

  // Unknown top-level keys
  for (const key of Object.getOwnPropertyNames(parsed)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`Unknown top-level field "${safeErrorToken(key)}" in hm.json.`);
    }
  }

  // Optional $schema string
  if (parsed.$schema !== undefined) {
    if (typeof parsed.$schema !== 'string' || !parsed.$schema.trim() || parsed.$schema.length > 512) {
      errors.push('Field "$schema" must be a non-empty string (<= 512 chars).');
    }
  }

  // schemaVersion (optional, must be 1)
  let schemaVersion = 1;
  if (parsed.schemaVersion !== undefined) {
    if (parsed.schemaVersion !== 1) {
      errors.push('Field "schemaVersion" must be integer 1.');
    } else {
      schemaVersion = 1;
    }
  }

  // Optional project name / description
  let name = null;
  if (parsed.name !== undefined && parsed.name !== null) {
    if (typeof parsed.name !== 'string' || !parsed.name.trim() || parsed.name.trim().length > 128 || CTRL_CHAR_RE.test(parsed.name)) {
      errors.push('Field "name" must be a non-empty string (<= 128 chars).');
    } else {
      name = parsed.name.trim();
    }
  }
  let description = null;
  if (parsed.description !== undefined && parsed.description !== null) {
    if (typeof parsed.description !== 'string' || parsed.description.trim().length > 512 || CTRL_CHAR_RE.test(parsed.description)) {
      errors.push('Field "description" must be a string (<= 512 chars).');
    } else {
      description = parsed.description.trim() || null;
    }
  }

  // harnesses / clis
  /** @type {Map<string, ManifestHarnessReq>} */
  const harnessMap = new Map();
  if (parsed.harnesses !== undefined) {
    parseHarnessesField(parsed.harnesses, 'harnesses', errors, harnessMap);
  }
  if (parsed.clis !== undefined) {
    parseHarnessesField(parsed.clis, 'clis', errors, harnessMap);
  }

  // mcp / requiredMcps
  /** @type {ManifestMcpReq[]} */
  const mcpList = [];
  /** @type {Map<string, ManifestMcpReq>} */
  const mcpSeen = new Map();
  if (parsed.mcp !== undefined) {
    parseMcpField(parsed.mcp, 'mcp', errors, mcpList, mcpSeen);
  }
  if (parsed.requiredMcps !== undefined) {
    parseMcpField(parsed.requiredMcps, 'requiredMcps', errors, mcpList, mcpSeen);
  }

  // instructions / canonicalInstructions (case-sensitive on Linux/WSL, case-folded on win32/darwin)
  /** @type {string[]} */
  const instructions = [];
  const instrSeen = new Set();
  for (const fieldName of ['instructions', 'canonicalInstructions']) {
    if (parsed[fieldName] === undefined) continue;
    const rawArr = parsed[fieldName];
    if (!Array.isArray(rawArr)) {
      errors.push(`Field "${fieldName}" must be an array of relative file path strings.`);
      continue;
    }
    if (rawArr.length > MAX_INSTRUCTION_ENTRIES) {
      errors.push(`Field "${fieldName}" exceeds maximum of ${MAX_INSTRUCTION_ENTRIES} entries.`);
      continue;
    }
    for (let i = 0; i < rawArr.length; i++) {
      const rel = validateRelativeInstructionPath(rawArr[i], `${fieldName}[${i}]`, errors);
      if (rel) {
        const key = foldPathKey(rel, platform);
        if (!instrSeen.has(key)) {
          instrSeen.add(key);
          instructions.push(rel);
        }
      }
    }
  }

  // rules constraints
  /** @type {ManifestRulesConfig} */
  const rules = {
    maxChars: null,
    maxLines: null,
    maxTokens: null,
    requireCanonical: false,
  };
  if (parsed.rules !== undefined) {
    if (!isPlainObject(parsed.rules)) {
      errors.push('Field "rules" must be an object.');
    } else {
      for (const k of Object.keys(parsed.rules)) {
        if (!ALLOWED_RULES_KEYS.has(k)) {
          errors.push(`Unknown property "${safeErrorToken(k)}" in "rules".`);
        }
      }
      const rObj = parsed.rules;
      if (rObj.maxChars !== undefined && rObj.maxChars !== null) {
        if (typeof rObj.maxChars !== 'number' || !Number.isInteger(rObj.maxChars) || rObj.maxChars < 1 || rObj.maxChars > 10_000_000) {
          errors.push('Field "rules.maxChars" must be a positive integer (1..10000000).');
        } else {
          rules.maxChars = rObj.maxChars;
        }
      }
      if (rObj.maxLines !== undefined && rObj.maxLines !== null) {
        if (typeof rObj.maxLines !== 'number' || !Number.isInteger(rObj.maxLines) || rObj.maxLines < 1 || rObj.maxLines > 100_000) {
          errors.push('Field "rules.maxLines" must be a positive integer (1..100000).');
        } else {
          rules.maxLines = rObj.maxLines;
        }
      }
      if (rObj.maxTokens !== undefined && rObj.maxTokens !== null) {
        if (typeof rObj.maxTokens !== 'number' || !Number.isInteger(rObj.maxTokens) || rObj.maxTokens < 1 || rObj.maxTokens > 2_500_000) {
          errors.push('Field "rules.maxTokens" must be a positive integer (1..2500000).');
        } else {
          rules.maxTokens = rObj.maxTokens;
        }
      }
      if (rObj.requireCanonical !== undefined) {
        if (typeof rObj.requireCanonical !== 'boolean') {
          errors.push('Field "rules.requireCanonical" must be a boolean.');
        } else {
          rules.requireCanonical = rObj.requireCanonical;
        }
      }
    }
  }

  // skills progressive-disclosure limits (#742)
  /** @type {ManifestSkillsConfig} */
  const skills = {};
  if (parsed.skills !== undefined) {
    if (!isPlainObject(parsed.skills)) {
      errors.push('Field "skills" must be an object.');
    } else {
      const sObj = parsed.skills;
      for (const k of Object.keys(sObj)) {
        const v = sObj[k];
        if (Object.prototype.hasOwnProperty.call(SKILLS_NUMERIC_LIMITS, k)) {
          const max = SKILLS_NUMERIC_LIMITS[k];
          if (v === null) continue;
          if (v === false || (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max)) skills[k] = v;
          else errors.push(`Field "skills.${k}" must be a positive integer (1..${max}) or false.`);
        } else if (SKILLS_BOOLEAN_KEYS.includes(k)) {
          if (typeof v === 'boolean') skills[k] = v;
          else errors.push(`Field "skills.${k}" must be a boolean.`);
        } else {
          errors.push(`Unknown property "${safeErrorToken(k)}" in "skills".`);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors: redactErrorList(errors), errorLine, manifest: null };
  }

  return {
    valid: true,
    errors: [],
    errorLine: null,
    manifest: {
      schemaVersion,
      name,
      description,
      harnesses: [...harnessMap.values()],
      mcp: mcpList,
      instructions,
      rules,
      skills,
    },
  };
}

/**
 * Bounded read-only enclosing Git root finder (zero subprocesses, never crosses tmpdir or user HOME).
 *
 * @param {string} startDir
 * @returns {{ isGitRepo: boolean, gitRoot: string | null }}
 */
function findEnclosingGitRoot(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return { isGitRepo: false, gitRoot: null };
  }
  const absStart = path.resolve(startDir);
  const normStart = normalizeFsPath(absStart);
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const normHome = normalizeFsPath(path.resolve(os.homedir()));

  let cur = absStart;
  for (let hop = 0; hop <= MAX_WALK_HOPS; hop++) {
    if (isRemoteOrWslUncPath(cur)) return { isGitRepo: false, gitRoot: null };
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      if (normCur === normTmp || (normRealTmp && normCur === normRealTmp) || (normCur === normHome && normStart !== normHome)) {
        return { isGitRepo: false, gitRoot: null };
      }
    }
    const gitStat = lstatSafe(path.join(cur, '.git'));
    if (gitStat && (gitStat.isDirectory() || gitStat.isFile())) {
      return { isGitRepo: true, gitRoot: cur };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { isGitRepo: false, gitRoot: null };
}

/**
 * Compute POSIX relative path under `baseDir`.
 * @param {string} absPath
 * @param {string} baseDir
 * @returns {string}
 */
function toRelPosix(absPath, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(absPath));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return path.basename(absPath);
  }
  return rel.split(path.sep).join('/');
}

/**
 * O(1)-memory single-FD streaming UTF-8 char & line counter for files larger than the fast-read cap
 * (up to `MAX_INSTRUCTION_STREAM_COUNT_BYTES` = 4 MiB). Returns `capped: true` if file exceeds 4 MiB.
 *
 * @param {string} filePath
 * @param {{ dev: bigint, ino: bigint } | null} expectedIdentity
 * @returns {{ ok: boolean, chars: number, lines: number, bytes: number, capped: boolean }}
 */
function streamCountCharsAndLinesBounded(filePath, expectedIdentity = null) {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { ok: false, chars: 0, lines: 0, bytes: 0, capped: false };
    if (expectedIdentity && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)) {
      return { ok: false, chars: 0, lines: 0, bytes: 0, capped: false };
    }
    const sizeBytes = Number(st.size);
    if (sizeBytes > MAX_INSTRUCTION_STREAM_COUNT_BYTES) {
      return { ok: true, chars: 0, lines: 0, bytes: sizeBytes, capped: true };
    }
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let totalRead = 0;
    let chars = 0;
    let newlines = 0;
    let endedWithNewline = false;

    while (totalRead <= MAX_INSTRUCTION_STREAM_COUNT_BYTES) {
      const toRead = Math.min(STREAM_CHUNK_BYTES, MAX_INSTRUCTION_STREAM_COUNT_BYTES + 1 - totalRead);
      const n = fs.readSync(fd, buf, 0, toRead, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > MAX_INSTRUCTION_STREAM_COUNT_BYTES) {
        return { ok: true, chars, lines: newlines, bytes: totalRead, capped: true };
      }
      const chunk = decoder.write(/** @type {any} */ (buf.subarray(0, n)));
      if (chunk.length > 0) {
        chars += chunk.length;
        for (let i = 0; i < chunk.length; i++) {
          if (chunk.charCodeAt(i) === 10) newlines++;
        }
        endedWithNewline = chunk.charCodeAt(chunk.length - 1) === 10;
      }
    }
    const tail = decoder.end();
    if (tail.length > 0) {
      chars += tail.length;
      for (let i = 0; i < tail.length; i++) {
        if (tail.charCodeAt(i) === 10) newlines++;
      }
      endedWithNewline = tail.charCodeAt(tail.length - 1) === 10;
    }
    const lines = chars === 0 ? 0 : endedWithNewline ? newlines : newlines + 1;
    return { ok: true, chars, lines, bytes: totalRead, capped: false };
  } catch {
    return { ok: false, chars: 0, lines: 0, bytes: 0, capped: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Discover and validate `hm.json` starting from `cwd` and walking upward to the enclosing git root
 * (or checking only `cwd` when not inside a git repo). Strictly bounded; never follows symlinks outside the root.
 *
 * @param {string} cwd
 * @param {{ gitRoot?: string | null, maxWalkHops?: number, platform?: string }} [opts]
 * @returns {ProjectManifestDiscoveryResult}
 */
export function discoverProjectManifest(cwd, opts = {}) {
  const empty = (gitRoot = null) => ({
    found: false,
    valid: true,
    status: /** @type {'absent'} */ ('absent'),
    path: null,
    relPath: null,
    projectRoot: null,
    gitRoot,
    sizeBytes: 0,
    errors: [],
    manifest: null,
  });

  if (typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) {
    return empty(null);
  }

  const absCwd = path.resolve(cwd);
  const repoInfo = opts.gitRoot !== undefined
    ? { isGitRepo: Boolean(opts.gitRoot), gitRoot: opts.gitRoot ? path.resolve(opts.gitRoot) : null }
    : findEnclosingGitRoot(absCwd);
  const boundaryRoot = repoInfo.isGitRepo && repoInfo.gitRoot ? path.resolve(repoInfo.gitRoot) : absCwd;
  const realBoundaryRoot = realpathSafe(boundaryRoot) || boundaryRoot;
  const containmentRoots = [
    boundaryRoot,
    ...(normalizeFsPath(realBoundaryRoot) !== normalizeFsPath(boundaryRoot) ? [realBoundaryRoot] : []),
  ];
  const maxHops = Number.isInteger(opts.maxWalkHops) && opts.maxWalkHops >= 0
    ? Math.min(opts.maxWalkHops, MAX_WALK_HOPS)
    : MAX_WALK_HOPS;

  let cur = absCwd;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (isRemoteOrWslUncPath(cur)) break;
    if (!containmentRoots.some((r) => isPathInsideDir(cur, r))) break;

    const candidate = path.join(cur, MANIFEST_FILENAME);
    const lst = lstatSafe(candidate);
    if (lst) {
      const relPath = toRelPosix(candidate, boundaryRoot);
      const resolved = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
      if (!resolved.ok || !resolved.path) {
        const isEscape = resolved.reason === 'protected-auth' || resolved.reason === 'remote-unc';
        return {
          found: true,
          valid: false,
          status: isEscape ? 'escape' : 'unreadable',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: 0,
          errors: redactErrorList([
            isEscape
              ? `hm.json (${relPath}) resolves to a disallowed or protected path.`
              : `hm.json (${relPath}) exists but could not be resolved (${resolved.reason || 'unreadable'}).`,
          ]),
          manifest: null,
        };
      }
      if (!containmentRoots.some((r) => isPathInsideDir(resolved.path, r))) {
        return {
          found: true,
          valid: false,
          status: 'escape',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: 0,
          errors: redactErrorList([`hm.json (${relPath}) symlink target resolves outside the project root boundary.`]),
          manifest: null,
        };
      }
      if (!resolved.isFile) {
        return {
          found: true,
          valid: false,
          status: 'invalid',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: 0,
          errors: redactErrorList([`hm.json (${relPath}) must be a regular file, not a directory or special file.`]),
          manifest: null,
        };
      }

      const fdRead = readFileBoundedSingleFd(
        resolved.path,
        MAX_MANIFEST_BYTES,
        resolved.identity ? { expectedIdentity: resolved.identity } : null
      );
      if (!fdRead.ok) {
        return {
          found: true,
          valid: false,
          status: 'unreadable',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: 0,
          errors: redactErrorList([`Unable to read hm.json (${relPath}): check file permissions.`]),
          manifest: null,
        };
      }
      if (fdRead.truncated) {
        return {
          found: true,
          valid: false,
          status: 'oversized',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: fdRead.sizeBytes,
          errors: redactErrorList([`hm.json (${relPath}) exceeds the 128 KiB maximum manifest size (${fdRead.sizeBytes} bytes).`]),
          manifest: null,
        };
      }

      const validation = validateProjectManifest(fdRead.text, { platform: opts.platform });
      if (!validation.valid) {
        return {
          found: true,
          valid: false,
          status: 'invalid',
          path: candidate,
          relPath,
          projectRoot: cur,
          gitRoot: repoInfo.gitRoot,
          sizeBytes: fdRead.sizeBytes,
          errors: validation.errors,
          manifest: null,
        };
      }

      return {
        found: true,
        valid: true,
        status: 'ok',
        path: candidate,
        relPath,
        projectRoot: cur,
        gitRoot: repoInfo.gitRoot,
        sizeBytes: fdRead.sizeBytes,
        errors: [],
        manifest: validation.manifest,
      };
    }

    if (normalizeFsPath(cur) === normalizeFsPath(boundaryRoot)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return empty(repoInfo.gitRoot);
}

/**
 * Comparison key of one absolute LOCAL path. POSIX filenames may start or end with whitespace
 * (`/work/app ` and `/work/app` are two directories), so the key keeps it; `normalizeFsPath` trims.
 * Windows ignores trailing spaces and case, so it keeps the shared normalization.
 *
 * @param {string} abs
 * @returns {string}
 */
function localPathKey(abs) {
  if (process.platform === 'win32') return normalizeFsPath(abs);
  const resolved = path.resolve(abs);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') || '/' : resolved;
}

/**
 * Normalized comparison forms (lexical + canonical) of a LOCAL path.
 * Remote/UNC/WSL paths are rejected BEFORE any filesystem call, so an MCP entry that points at a
 * network share or a stopped WSL distro can never wake it. Returns `[]` for such paths.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function localPathForms(raw) {
  // `.trim()` only rejects blank input. The path itself stays exact.
  if (typeof raw !== 'string' || !raw.trim()) return [];
  if (isRemoteOrWslUncPath(raw.trim())) return [];
  const abs = path.resolve(raw);
  if (isRemoteOrWslUncPath(abs)) return [];
  const forms = [localPathKey(abs)];
  const resolved = resolveLocalPathSafe(abs, { rejectProtectedAuth: false });
  if (resolved.ok && resolved.path) {
    const normReal = localPathKey(resolved.path);
    if (!forms.includes(normReal)) forms.push(normReal);
  }
  return forms;
}

/**
 * Build the set of directories whose project-scoped MCP configs apply to the audited project:
 * `cwd`, `projectRoot`, and every directory on the exact chain from `cwd` up to the boundary
 * (`gitRoot`, else `projectRoot`). Sibling directories (e.g. `packages/b` for `packages/a`) are never included.
 *
 * @param {{ cwd: string, projectRoot: string, gitRoot?: string | null }} opts
 * @returns {Set<string>}
 */
export function buildActiveProjectDirs({ cwd, projectRoot, gitRoot = null }) {
  /** @type {Set<string>} */
  const dirs = new Set();
  const cwdForms = localPathForms(cwd);
  const boundaryForms = new Set([...localPathForms(projectRoot), ...localPathForms(gitRoot)]);
  const topForms = new Set(localPathForms(gitRoot || projectRoot));
  for (const form of boundaryForms) dirs.add(form);
  for (const start of cwdForms) {
    /** @type {string[]} */
    const chain = [];
    let cur = start;
    let reachedTop = false;
    for (let hop = 0; hop <= MAX_WALK_HOPS; hop++) {
      chain.push(cur);
      if (topForms.has(cur)) {
        reachedTop = true;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    // Only trust the ancestor chain when cwd really lies under the project boundary.
    if (reachedTop) for (const d of chain) dirs.add(d);
    else dirs.add(start);
  }
  return dirs;
}

const PROJECT_HARNESS_CONFIG_DIRS = new Set([
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.opencode',
  '.vscode',
  '.windsurf',
  '.kiro',
  '.roo',
  '.amazonq',
  '.github',
]);

/**
 * Determine whether a project-scoped MCP server entry belongs to the active project directories.
 * Exact directory match only: never "any descendant of the Git root".
 *
 * @param {{ projectPath?: string | null, configPath?: string | null }} srv
 * @param {Set<string>} activeProjectDirs
 * @returns {boolean}
 */
function matchesAuditedProject(srv, activeProjectDirs) {
  if (typeof srv.projectPath === 'string' && srv.projectPath.trim()) {
    return localPathForms(srv.projectPath).some((form) => activeProjectDirs.has(form));
  }
  if (typeof srv.configPath === 'string' && srv.configPath.trim()) {
    const rawCfg = srv.configPath;
    if (isRemoteOrWslUncPath(rawCfg.trim())) return false;
    // Owning directory of a project config: `<dir>/.mcp.json`, `<dir>/.cursor/mcp.json`, `<dir>/.codex/config.toml`.
    // Only a known harness config directory is stripped: `<dir>/.sibling/mcp.json` belongs to `.sibling`, not `<dir>`.
    let ownerDir = path.dirname(path.resolve(rawCfg));
    if (PROJECT_HARNESS_CONFIG_DIRS.has(path.basename(ownerDir).toLowerCase())) {
      ownerDir = path.dirname(ownerDir);
    }
    return localPathForms(ownerDir).some((form) => activeProjectDirs.has(form));
  }
  return false;
}

/**
 * @typedef {{ name: string, harnessId: string | null, scope: 'project' | 'user' }} ManifestMcpCandidate
 */

/**
 * Normalize repo-local and ecosystem MCP server entries into the candidate list that
 * `isManifestMcpRequirementSatisfied` matches against. Disabled entries and project-scoped
 * entries that belong to another project are dropped.
 *
 * @param {{
 *   repoMcpServers?: Array<any> | null,
 *   ecosystemMcpServers?: Array<any> | null,
 *   activeProjectDirs?: Set<string>,
 * }} opts
 * @returns {ManifestMcpCandidate[]}
 */
export function collectManifestMcpCandidates({ repoMcpServers = [], ecosystemMcpServers = [], activeProjectDirs = new Set() }) {
  /** @type {ManifestMcpCandidate[]} */
  const out = [];
  // Repo entries arrive nearest directory first (cwd, then each ancestor). The nearest definition of a server
  // decides for its harness: a child `.codex/config.toml` that disables a server overrides an enabled root entry.
  /** @type {Set<string>} */
  const resolvedRepoKeys = new Set();
  for (const srv of Array.isArray(repoMcpServers) ? repoMcpServers : []) {
    if (!srv || typeof srv.name !== 'string' || !srv.name.trim()) continue;
    const name = srv.name.trim().toLowerCase();
    const harnessId = String(srv.harnessId || srv.harness || '').trim().toLowerCase() || null;
    const layerKey = `${harnessId || ''}|${name}`;
    if (resolvedRepoKeys.has(layerKey)) continue;
    resolvedRepoKeys.add(layerKey);
    if (srv.disabled === true || srv.enabled === false) continue;
    out.push({
      name,
      harnessId,
      scope: 'project',
    });
  }
  for (const srv of Array.isArray(ecosystemMcpServers) ? ecosystemMcpServers : []) {
    if (!srv || typeof srv.name !== 'string' || !srv.name.trim()) continue;
    if (srv.disabled === true || srv.enabled === false) continue;
    const rawScope = String(srv.scope || '').trim().toLowerCase();
    const isProjectScoped = rawScope === 'project' || rawScope === 'workspace';
    // Exclude project-scoped entries that belong to a different project or sibling package
    if (isProjectScoped && !matchesAuditedProject(srv, activeProjectDirs)) continue;
    out.push({
      name: srv.name.trim().toLowerCase(),
      harnessId: String(srv.harnessId || srv.source || '').trim().toLowerCase() || null,
      scope: isProjectScoped ? 'project' : 'user',
    });
  }
  return out;
}

export function manifestMcpRequirementKey(req) {
  return `project-mcp-missing:${hashKey(`${req.name.toLowerCase()}|${req.scope}|${req.harnesses.join(',')}`)}`;
}

/**
 * Full match criteria for one `hm.json` MCP requirement: name + scope + harness.
 *
 * @param {ManifestMcpReq} req
 * @param {ManifestMcpCandidate[]} candidates
 * @returns {boolean}
 */
export function isManifestMcpRequirementSatisfied(req, candidates) {
  const targetName = req.name.toLowerCase();
  return candidates.some((srv) => {
    if (srv.name !== targetName) return false;
    if (req.scope === 'project' && srv.scope !== 'project') return false;
    if ((req.scope === 'user' || req.scope === 'global') && srv.scope !== 'user') return false;
    if (req.harnesses.length > 0 && (!srv.harnessId || !req.harnesses.includes(srv.harnessId))) {
      return false;
    }
    return true;
  });
}

/**
 * Redact every manifest-derived display field of Doctor findings before they leave this module.
 *
 * @param {Array<Record<string, any>>} items
 * @returns {Array<Record<string, any>>}
 */
function redactManifestItems(items) {
  for (const it of items) {
    // GitHub annotations need the real file location. Keep it apart from the redacted display `path`, as a
    // non-enumerable field, so that `JSON.stringify` and object spreads never serialize it.
    if (typeof it.path === 'string' && it.path) {
      Object.defineProperty(it, 'annotationPath', { value: it.path, enumerable: false, configurable: true });
    }
    // `path`, `relPath` and `harness` come from hm.json too (instruction paths, harness IDs): a credential-shaped
    // string must not survive in them. Filesystem work is finished by now, so only the output copy is redacted.
    for (const field of ['title', 'subtitle', 'detail', 'remediation', 'path', 'relPath', 'harness']) {
      if (typeof it[field] === 'string') it[field] = redactSensitiveOutput(it[field]);
    }
  }
  return items;
}

/**
 * Evaluate a discovered project manifest against installed harnesses, configured MCP servers,
 * and project instruction files, producing structured Doctor findings.
 *
 * @param {{
 *   manifestResult: ProjectManifestDiscoveryResult,
 *   cwd?: string,
 *   harnesses?: Array<{ id?: string, name?: string, installed?: boolean, installedVersion?: string | null, commands?: string[] }>,
 *   repoMcpServers?: Array<{ name?: string, harnessId?: string | null, harness?: string | null, scope?: string | null, projectPath?: string | null, configPath?: string | null, enabled?: boolean, disabled?: boolean }>,
 *   ecosystemMcpServers?: Array<{ name?: string, harnessId?: string | null, source?: string | null, scope?: string | null, projectPath?: string | null, configPath?: string | null, enabled?: boolean, disabled?: boolean }>,
 *   compareSemver?: (a: string, b: string) => number | null,
 *   skipHostHarnessCheck?: boolean,
 *   skipUserMcpCheck?: boolean,
 *   harnessScanFailed?: boolean,
 *   userMcpScanFailed?: boolean,
 *   platform?: string,
 * }} opts
 * @returns {{
 *   found: boolean,
 *   valid: boolean,
 *   status: string,
 *   path: string | null,
 *   relPath: string | null,
 *   projectRoot: string | null,
 *   hostChecksSkipped: boolean,
 *   checks: {
 *     harnessesChecked: number,
 *     harnessesMissing: number,
 *     harnessesOutdated: number,
 *     harnessesSkipped: number,
 *     mcpsChecked: number,
 *     mcpsMissing: number,
 *     mcpsSkipped: number,
 *     instructionsChecked: number,
 *     instructionsMissing: number,
 *   },
 *   items: Array<Record<string, any>>,
 * }}
 */
export function evaluateProjectManifest({
  manifestResult,
  cwd,
  harnesses = [],
  repoMcpServers = [],
  ecosystemMcpServers = [],
  compareSemver = compareSemverSafe,
  skipHostHarnessCheck = false,
  skipUserMcpCheck = false,
  harnessScanFailed = false,
  userMcpScanFailed = false,
  platform = process.platform,
}) {
  const checks = {
    harnessesChecked: 0,
    harnessesMissing: 0,
    harnessesOutdated: 0,
    harnessesSkipped: 0,
    mcpsChecked: 0,
    mcpsMissing: 0,
    mcpsSkipped: 0,
    instructionsChecked: 0,
    instructionsMissing: 0,
  };
  /** @type {Array<Record<string, any>>} */
  const items = [];

  if (!manifestResult || !manifestResult.found) {
    return {
      found: false,
      valid: true,
      status: 'absent',
      path: null,
      relPath: null,
      projectRoot: null,
      hostChecksSkipped: false,
      checks,
      items,
    };
  }

  const manifestPath = manifestResult.path;
  const manifestRel = manifestResult.relPath || MANIFEST_FILENAME;
  const absCwd = cwd ? path.resolve(cwd) : process.cwd();
  const projectRoot = manifestResult.projectRoot || absCwd;
  const realProjectRoot = realpathSafe(projectRoot) || projectRoot;
  const containmentRoots = [
    projectRoot,
    ...(normalizeFsPath(realProjectRoot) !== normalizeFsPath(projectRoot) ? [realProjectRoot] : []),
  ];
  const activeProjectDirs = buildActiveProjectDirs({ cwd: absCwd, projectRoot, gitRoot: manifestResult.gitRoot });

  // 1. Invalid / malformed manifest
  if (!manifestResult.valid || !manifestResult.manifest) {
    const errList = Array.isArray(manifestResult.errors) && manifestResult.errors.length > 0
      ? redactErrorList(manifestResult.errors)
      : ['hm.json failed schema validation.'];
    const summaryErrors = errList.slice(0, 5).join(' ');
    const moreNote = errList.length > 5 ? ` (+${errList.length - 5} more error(s))` : '';
    const remediation = `Fix the schema or JSON errors in ${manifestRel} (supported keys: schemaVersion, name, description, harnesses/clis, mcp/requiredMcps, instructions/canonicalInstructions, rules).`;
    items.push({
      key: `project-manifest-invalid:${hashKey(normalizeFsPath(manifestPath || manifestRel))}`,
      kind: 'project-manifest-invalid',
      severity: 'error',
      title: `Invalid project manifest: ${manifestRel}`,
      subtitle: `${errList.length} validation error(s)`,
      detail: `${summaryErrors}${moreNote} Remediation: ${remediation}`,
      remediation,
      harness: null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: manifestResult.sizeBytes || 0,
    });
    return {
      found: true,
      valid: false,
      status: manifestResult.status,
      path: manifestPath,
      relPath: manifestRel,
      projectRoot,
      hostChecksSkipped: false,
      checks,
      items: redactManifestItems(items),
    };
  }

  const manifest = manifestResult.manifest;
  let hostChecksSkipped = false;

  // 2. Required harnesses & minVersion checks
  if (harnessScanFailed && manifest.harnesses.length > 0) {
    // A failed scan is NOT an empty inventory: report the check as incomplete, never "every harness missing".
    checks.harnessesSkipped = manifest.harnesses.length;
    hostChecksSkipped = true;
    const remediation = 'Re-run `hm doctor` to check installed harnesses and minimum versions.';
    items.push({
      key: `host-check-incomplete:harnesses:${hashKey(normalizeFsPath(manifestPath || manifestRel))}`,
      kind: 'host-check-skipped',
      severity: 'warn',
      title: `Host harness check incomplete for ${manifest.harnesses.length} requirement(s): the harness scan failed`,
      subtitle: 'incomplete check',
      detail: `${manifestRel} declares required harness(es), but the host harness scan did not complete, so hm could not check them. No harness is reported missing. Remediation: ${remediation}`,
      remediation,
      harness: null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: 0,
    });
  } else if (skipHostHarnessCheck && manifest.harnesses.length > 0) {
    checks.harnessesSkipped = manifest.harnesses.length;
    hostChecksSkipped = true;
    const names = manifest.harnesses.map((h) => h.id).join(', ');
    const remediation = 'Run `hm doctor` (full host mode) to verify installed harness binaries and minimum versions.';
    items.push({
      key: `host-check-skipped:harnesses:${hashKey(normalizeFsPath(manifestPath || manifestRel))}`,
      kind: 'host-check-skipped',
      severity: 'info',
      title: `Skipped host harness check for ${manifest.harnesses.length} requirement(s) in repo-only mode`,
      subtitle: 'repo-only audit',
      detail: `${manifestRel} declares required harness(es) (${names}), which are skipped during repo-only \`hm doctor --project\` audits to avoid host binary execution and HOME reads. Remediation: ${remediation}`,
      remediation,
      harness: null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: 0,
    });
  } else {
    const harnessList = Array.isArray(harnesses) ? harnesses : [];
    for (const req of manifest.harnesses) {
      checks.harnessesChecked++;
      const matched = harnessList.find((h) => {
        if (!h) return false;
        const hId = typeof h.id === 'string' ? h.id.trim().toLowerCase() : '';
        if (hId === req.id) return true;
        if (Array.isArray(h.commands)) {
          return h.commands.some((cmd) => typeof cmd === 'string' && cmd.trim().toLowerCase() === req.id);
        }
        return false;
      });

      if (!matched || !matched.installed) {
        checks.harnessesMissing++;
        const severity = req.optional ? 'warn' : 'error';
        const minSuffix = req.minVersion ? ` (>= ${req.minVersion})` : '';
        const remediation = `Install "${req.id}" (e.g. \`hm install ${req.id}\`) or update "${manifestRel}".`;
        items.push({
          key: `project-harness-missing:${hashKey(req.id)}`,
          kind: 'project-harness-missing',
          severity,
          title: `Required harness "${req.id}"${minSuffix} is not installed`,
          subtitle: req.optional ? 'optional in hm.json' : 'required by hm.json',
          detail: `${manifestRel} requires harness "${req.id}"${minSuffix}, which is not installed on this host. Remediation: ${remediation}`,
          remediation,
          harness: req.id,
          path: manifestPath,
          relPath: manifestRel,
          line: 1,
          sizeBytes: 0,
        });
        continue;
      }

      if (req.minVersion) {
        const installedVer = typeof matched.installedVersion === 'string' ? matched.installedVersion.trim() : '';
        const cmp = installedVer ? compareSemver(installedVer, req.minVersion) : null;
        if (cmp === null) {
          checks.harnessesOutdated++;
          const remediation = `Verify "${req.id}" version meets >= ${req.minVersion} (run \`hm status --fresh\` or \`hm update ${req.id}\`).`;
          items.push({
            key: `project-harness-version:${hashKey(req.id)}`,
            kind: 'project-harness-version',
            severity: 'warn',
            title: `Unable to verify "${req.id}" version against >= ${req.minVersion}`,
            subtitle: 'version unknown',
            detail: `${manifestRel} requires "${req.id}" >= ${req.minVersion}, but the installed version could not be parsed (${installedVer || 'unknown'}). Remediation: ${remediation}`,
            remediation,
            harness: req.id,
            path: manifestPath,
            relPath: manifestRel,
            line: 1,
            sizeBytes: 0,
          });
        } else if (cmp < 0) {
          checks.harnessesOutdated++;
          const severity = req.optional ? 'warn' : 'error';
          const remediation = `Upgrade "${req.id}" from v${installedVer.replace(/^v/i, '')} to >= v${req.minVersion} (e.g. \`hm update ${req.id}\`).`;
          items.push({
            key: `project-harness-version:${hashKey(req.id)}`,
            kind: 'project-harness-version',
            severity,
            title: `Harness "${req.id}" v${installedVer.replace(/^v/i, '')} is below required >= v${req.minVersion}`,
            subtitle: `v${installedVer.replace(/^v/i, '')} < v${req.minVersion}`,
            detail: `${manifestRel} requires "${req.id}" >= v${req.minVersion}, but v${installedVer.replace(/^v/i, '')} is installed. Remediation: ${remediation}`,
            remediation,
            harness: req.id,
            path: manifestPath,
            relPath: manifestRel,
            line: 1,
            sizeBytes: 0,
          });
        }
      }
    }
  }

  // 3. Required MCP servers (repo-local + audited-project/user ecosystem MCPs)
  const combinedMcps = collectManifestMcpCandidates({ repoMcpServers, ecosystemMcpServers, activeProjectDirs });

  /** @type {string[]} */
  const skippedUserMcpNames = [];
  /** @type {string[]} */
  const incompleteUserMcpNames = [];
  let canonicalSource;
  for (const req of manifest.mcp) {
    const matched = isManifestMcpRequirementSatisfied(req, combinedMcps);

    if (matched) {
      checks.mcpsChecked++;
      continue;
    }

    // A failed user MCP scan is NOT an empty inventory: report an incomplete check, never a missing server.
    if (userMcpScanFailed) {
      checks.mcpsSkipped++;
      hostChecksSkipped = true;
      incompleteUserMcpNames.push(req.name);
      continue;
    }

    // In repo-only mode (`skipUserMcpCheck`), do not probe user HOME or falsely fail non-project MCPs
    if (skipUserMcpCheck && req.scope !== 'project') {
      checks.mcpsSkipped++;
      hostChecksSkipped = true;
      skippedUserMcpNames.push(req.name);
      continue;
    }

    checks.mcpsChecked++;
    checks.mcpsMissing++;
    const severity = req.optional ? 'warn' : 'error';
    const scopeHint = req.scope !== 'any' ? ` (${req.scope} scope)` : '';
    const harnessHint = req.harnesses.length > 0 ? ` for ${req.harnesses.join(', ')}` : '';
    const remediation = req.scope === 'project'
      ? `Add MCP server "${req.name}" to .mcp.json (or project harness config) and re-run \`hm doctor --project\`.`
      : `Configure MCP server "${req.name}"${scopeHint}${harnessHint} in .mcp.json or your user harness config, or browse with \`hm discover mcp\`.`;
    if (canonicalSource === undefined && ['any', 'project'].includes(req.scope)) {
      canonicalSource = readProjectMcpSource(projectRoot);
    }
    const syncSpec = missingMcpSyncSpec(projectRoot, req, canonicalSource, Array.isArray(repoMcpServers) ? repoMcpServers : []);
    items.push({
      key: manifestMcpRequirementKey(req),
      kind: 'project-mcp-missing',
      canSyncMcp: Boolean(syncSpec),
      severity,
      title: `Required MCP server "${req.name}" is not configured${scopeHint}${harnessHint}`,
      subtitle: req.optional ? 'optional in hm.json' : 'required by hm.json',
      detail: `${manifestRel} requires MCP server "${req.name}"${scopeHint}${harnessHint}, which was not found in enabled project or user MCP configs. Remediation: ${remediation}`,
      remediation,
      harness: req.harnesses.length === 1 ? req.harnesses[0] : null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: 0,
    });
  }

  if (incompleteUserMcpNames.length > 0) {
    const remediation = 'Re-run `hm doctor` to check user-scope MCP configs.';
    items.push({
      key: `host-check-incomplete:mcp:${hashKey(normalizeFsPath(manifestPath || manifestRel))}`,
      kind: 'host-check-skipped',
      severity: 'warn',
      title: `User-scope MCP check incomplete for ${incompleteUserMcpNames.length} server(s): the MCP config scan failed`,
      subtitle: 'incomplete check',
      detail: `${manifestRel} declares MCP server(s) (${incompleteUserMcpNames.join(', ')}) that repository MCP configs do not satisfy, and the user MCP config scan did not complete. No server is reported missing. Remediation: ${remediation}`,
      remediation,
      harness: null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: 0,
    });
  }

  if (skippedUserMcpNames.length > 0) {
    const remediation = 'Run `hm doctor` (full host mode) to verify user-global MCP configs, or add the server to `.mcp.json` with `scope: "project"`.';
    items.push({
      key: `host-check-skipped:mcp:${hashKey(normalizeFsPath(manifestPath || manifestRel))}`,
      kind: 'host-check-skipped',
      severity: 'info',
      title: `Skipped user-scope MCP check for ${skippedUserMcpNames.length} server(s) in repo-only mode`,
      subtitle: 'repo-only audit',
      detail: `${manifestRel} declares MCP server(s) (${skippedUserMcpNames.join(', ')}) not present in repository MCP configs; user HOME configs are not scanned in repo-only \`hm doctor --project\` mode. Remediation: ${remediation}`,
      remediation,
      harness: null,
      path: manifestPath,
      relPath: manifestRel,
      line: 1,
      sizeBytes: 0,
    });
  }

  // 4. Required canonical instruction files + rules constraints
  const requiredInstrList = manifest.instructions.length > 0
    ? manifest.instructions
    : manifest.rules.requireCanonical
      ? ['AGENTS.md']
      : [];

  /** @type {Array<{ relPath: string, absPath: string, realPath: string, identity: { dev: bigint, ino: bigint } | null, text: string, sizeBytes: number, truncated: boolean }>} */
  const presentRuleFiles = [];
  const checkedCanonPaths = new Set();

  for (const relInstr of requiredInstrList) {
    checks.instructionsChecked++;
    const absInstr = path.resolve(projectRoot, relInstr);
    const resolved = resolveLocalPathSafe(absInstr, { rejectProtectedAuth: true });
    if (!resolved.ok || !resolved.path || !resolved.isFile || !containmentRoots.some((r) => isPathInsideDir(resolved.path, r))) {
      checks.instructionsMissing++;
      const reason =
        resolved.ok && resolved.path && !containmentRoots.some((r) => isPathInsideDir(resolved.path, r))
          ? 'symlink resolves outside project root'
          : resolved.ok && !resolved.isFile
            ? 'not a regular file'
            : resolved.reason === 'protected-auth'
              ? 'disallowed protected path'
              : 'file not found';
      const remediation = `Create ${relInstr} at the project root (or update "instructions" in ${manifestRel}).`;
      items.push({
        key: `project-instruction-missing:${hashKey(foldPathKey(relInstr, platform))}`,
        kind: 'project-instruction-missing',
        severity: 'error',
        title: `Required canonical instruction file missing: ${relInstr}`,
        subtitle: reason,
        detail: `${manifestRel} requires canonical instruction file "${relInstr}", which is missing or unreadable (${reason}). Remediation: ${remediation}`,
        remediation,
        harness: null,
        path: absInstr,
        relPath: relInstr,
        missingInstructionSibling: ROOT_INSTRUCTIONS.includes(relInstr) &&
          resolved.reason === 'not-found' && !lstatSafe(absInstr) &&
          ROOT_INSTRUCTIONS.some((name) =>
            name !== relInstr && lstatSafe(path.join(projectRoot, name))?.isFile()),
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    const fdRead = readFileBoundedSingleFd(
      resolved.path,
      MAX_INSTRUCTION_INSPECT_BYTES,
      resolved.identity ? { expectedIdentity: resolved.identity } : null
    );
    if (!fdRead.ok) {
      checks.instructionsMissing++;
      const remediation = `Check read permissions on ${relInstr} so coding agents can load project instructions.`;
      items.push({
        key: `project-instruction-missing:${hashKey(foldPathKey(relInstr, platform))}`,
        kind: 'project-instruction-missing',
        severity: 'error',
        title: `Required canonical instruction file unreadable: ${relInstr}`,
        subtitle: 'unreadable',
        detail: `${manifestRel} requires "${relInstr}", but it could not be opened for reading. Remediation: ${remediation}`,
        remediation,
        harness: null,
        path: absInstr,
        relPath: relInstr,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    checkedCanonPaths.add(normalizeFsPath(resolved.path));
    presentRuleFiles.push({
      relPath: relInstr,
      absPath: absInstr,
      realPath: resolved.path,
      identity: resolved.identity || null,
      text: fdRead.text,
      sizeBytes: fdRead.sizeBytes,
      truncated: Boolean(fdRead.truncated),
    });
  }

  // Apply optional `rules` size limits (`maxChars`, `maxLines`, `maxTokens`) to required & standard root instruction files
  const hasRuleLimits =
    manifest.rules.maxChars !== null ||
    manifest.rules.maxLines !== null ||
    manifest.rules.maxTokens !== null;

  if (hasRuleLimits) {
    for (const defaultRel of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md']) {
      const absCand = path.resolve(projectRoot, defaultRel);
      const resolved = resolveLocalPathSafe(absCand, { rejectProtectedAuth: true });
      if (!resolved.ok || !resolved.path || !resolved.isFile) continue;
      if (!containmentRoots.some((r) => isPathInsideDir(resolved.path, r))) continue;
      const norm = normalizeFsPath(resolved.path);
      if (checkedCanonPaths.has(norm)) continue;
      const fdRead = readFileBoundedSingleFd(
        resolved.path,
        MAX_INSTRUCTION_INSPECT_BYTES,
        resolved.identity ? { expectedIdentity: resolved.identity } : null
      );
      if (!fdRead.ok) continue;
      checkedCanonPaths.add(norm);
      presentRuleFiles.push({
        relPath: defaultRel,
        absPath: absCand,
        realPath: resolved.path,
        identity: resolved.identity || null,
        text: fdRead.text,
        sizeBytes: fdRead.sizeBytes,
        truncated: Boolean(fdRead.truncated),
      });
    }

    for (const rf of presentRuleFiles) {
      const keyToken = hashKey(foldPathKey(rf.relPath, platform));
      let charCount = rf.text.length;
      let lineCount = countRuleLines(rf.text);
      let capped = false;
      let exactCountAvailable = !rf.truncated;

      // Never let a truncated bounded read falsely pass maxChars/maxLines (Fix #12)
      if (rf.truncated) {
        const streamed = streamCountCharsAndLinesBounded(rf.realPath, rf.identity);
        if (streamed.ok && !streamed.capped) {
          charCount = streamed.chars;
          lineCount = streamed.lines;
          exactCountAvailable = true;
        } else {
          capped = true;
          exactCountAvailable = false;
        }
      }

      const estTokens = estimateRuleTokens(rf.sizeBytes);

      if (capped && (manifest.rules.maxChars !== null || manifest.rules.maxLines !== null)) {
        const remediation = `Reduce ${rf.relPath} below 4 MiB so hm can verify "rules.maxChars"/"rules.maxLines" in ${manifestRel}.`;
        items.push({
          key: `instruction-size:manifest-truncated:${keyToken}`,
          kind: 'instruction-size',
          severity: 'warn',
          title: `Instruction file exceeds verification cap (>4 MiB) for hm.json rules check: ${rf.relPath}`,
          subtitle: `${rf.sizeBytes} bytes (truncated)`,
          detail: `${rf.relPath} (${rf.sizeBytes} bytes) exceeds the 4 MiB streaming verification cap and could not be verified as within ${manifestRel} rules limits. Remediation: ${remediation}`,
          remediation,
          harness: null,
          path: rf.absPath,
          relPath: rf.relPath,
          line: 1,
          sizeBytes: rf.sizeBytes,
        });
      } else {
        if (exactCountAvailable && manifest.rules.maxChars !== null && charCount > manifest.rules.maxChars) {
          const remediation = `Trim ${rf.relPath} to <= ${manifest.rules.maxChars} characters (currently ${charCount}) or adjust "rules.maxChars" in ${manifestRel}.`;
          items.push({
            key: `instruction-size:manifest-maxChars:${keyToken}`,
            kind: 'instruction-size',
            severity: 'warn',
            title: `Instruction file exceeds hm.json maxChars (${charCount} > ${manifest.rules.maxChars}): ${rf.relPath}`,
            subtitle: `${charCount} chars`,
            detail: `${rf.relPath} has ${charCount} characters, exceeding the "rules.maxChars" limit of ${manifest.rules.maxChars} in ${manifestRel}. Remediation: ${remediation}`,
            remediation,
            harness: null,
            path: rf.absPath,
            relPath: rf.relPath,
            line: 1,
            sizeBytes: rf.sizeBytes,
          });
        }
        if (exactCountAvailable && manifest.rules.maxLines !== null && lineCount > manifest.rules.maxLines) {
          const remediation = `Trim ${rf.relPath} to <= ${manifest.rules.maxLines} lines (currently ${lineCount}) or adjust "rules.maxLines" in ${manifestRel}.`;
          items.push({
            key: `instruction-size:manifest-maxLines:${keyToken}`,
            kind: 'instruction-size',
            severity: 'warn',
            title: `Instruction file exceeds hm.json maxLines (${lineCount} > ${manifest.rules.maxLines}): ${rf.relPath}`,
            subtitle: `${lineCount} lines`,
            detail: `${rf.relPath} has ${lineCount} lines, exceeding the "rules.maxLines" limit of ${manifest.rules.maxLines} in ${manifestRel}. Remediation: ${remediation}`,
            remediation,
            harness: null,
            path: rf.absPath,
            relPath: rf.relPath,
            line: 1,
            sizeBytes: rf.sizeBytes,
          });
        }
      }

      if (manifest.rules.maxTokens !== null && estTokens > manifest.rules.maxTokens) {
        const remediation = `Trim ${rf.relPath} to <= ~${manifest.rules.maxTokens} tokens (currently ~${estTokens}) or adjust "rules.maxTokens" in ${manifestRel}.`;
        items.push({
          key: `instruction-size:manifest-maxTokens:${keyToken}`,
          kind: 'instruction-size',
          severity: 'warn',
          title: `Instruction file exceeds hm.json maxTokens (~${estTokens} > ${manifest.rules.maxTokens}): ${rf.relPath}`,
          subtitle: `~${estTokens} tokens`,
          detail: `${rf.relPath} is estimated at ~${estTokens} tokens, exceeding the "rules.maxTokens" limit of ${manifest.rules.maxTokens} in ${manifestRel}. Remediation: ${remediation}`,
          remediation,
          harness: null,
          path: rf.absPath,
          relPath: rf.relPath,
          line: 1,
          sizeBytes: rf.sizeBytes,
        });
      }
    }
  }

  return {
    found: true,
    valid: true,
    status: 'ok',
    path: manifestPath,
    relPath: manifestRel,
    projectRoot,
    hostChecksSkipped,
    checks,
    items: redactManifestItems(items),
  };
}
