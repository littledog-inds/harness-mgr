import { redactSensitiveOutput } from './redaction.js';

/** `skills` limits for the #742 progressive-disclosure lint: numeric limit -> inclusive maximum. */
const SKILLS_NUMERIC_LIMITS = Object.freeze({ maxDescriptionChars: 100_000, maxDiscoveryTokens: 2_500_000, maxBodyLines: 100_000 });
const SKILLS_BOOLEAN_KEYS = Object.freeze(['requireCursorGlobs', 'allowStartupSkillImports']);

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
 * Redact and bound an untrusted label (e.g. unknown key name) before placing in validation errors.
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
export function safeErrorToken(raw, maxLen = 48) {
  const redacted = redactSensitiveOutput(String(raw ?? '')).replace(/[\r\n\t]+/g, ' ').trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, maxLen)}...`;
}

/**
 * Return true when `val` is a plain JSON object (non-null, non-array).
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} value
 * @param {string[]} errors
 */
export function parseManifestSkills(value, errors) {
  /** @type {ManifestSkillsConfig} */
  const skills = {};
  if (value !== undefined) {
    if (!isPlainObject(value)) {
      errors.push('Field "skills" must be an object.');
    } else {
      const sObj = value;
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
  return skills;
}

const ALLOWED_RULES_KEYS = new Set(['maxChars', 'maxLines', 'maxTokens', 'requireCanonical']);

/**
 * @param {unknown} value
 * @param {string[]} errors
 */
export function parseManifestRules(value, errors) {
  /** @type {import('./project-manifest.js').ManifestRulesConfig} */
  const rules = {
    maxChars: null,
    maxLines: null,
    maxTokens: null,
    requireCanonical: false,
  };
  if (value !== undefined) {
    if (!isPlainObject(value)) {
      errors.push('Field "rules" must be an object.');
    } else {
      for (const k of Object.keys(value)) {
        if (!ALLOWED_RULES_KEYS.has(k)) {
          errors.push(`Unknown property "${safeErrorToken(k)}" in "rules".`);
        }
      }
      const rObj = value;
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
  return rules;
}
