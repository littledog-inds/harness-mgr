// SKILL.md YAML frontmatter parser shared by the skill inventory (`skills.js`) and the
// progressive-disclosure measurement (`skill-tiers.js`).

import { sanitizeDisplayUrl } from './shared.js';
import { splitFrontmatter } from '../parsers/frontmatter.js';
import { stripYamlScalar } from '../parsers/yaml.js';
import { redactSensitiveOutput } from '../redaction.js';

// Strip complete ANSI/C1/C0/bidi/Tag controls while preserving credential boundaries and redacting
// embedded secrets or indirect prompt-injection markers before frontmatter display fields leave the parser.
function cleanFrontmatterDisplayText(val) {
  return redactSensitiveOutput(String(val ?? ''), { sanitizeUntrustedMetadata: true });
}

// Non-control Unicode spaces (`\u00A0`, `\u2000`-`\u200A`, etc.) that `.replace(/\s+/g, ' ')` turns
// into ASCII spaces. Normalize them BEFORE redaction while leaving C0 controls (`\x0b`, `\x0c`) and
// stealth/bidi chars (`\u200E`, `\uFEFF`) intact so the redactor strips them without splitting tokens.
const UNICODE_SPACE_SEP_RE = /[\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]/g;

function cleanFrontmatterDescription(raw, sanitizeDisplay) {
  const str = String(raw ?? '');
  if (!sanitizeDisplay) return str.replace(/\s+/g, ' ').trim();
  const spaceNorm = str.replace(UNICODE_SPACE_SEP_RE, ' ');
  const pass1 = cleanFrontmatterDisplayText(spaceNorm);
  const collapsed = pass1.replace(/\s+/g, ' ').trim();
  if (collapsed === pass1) return collapsed;
  // Re-redact if collapsing newlines/tabs formed a new credential or directive (e.g. `Bearer\n<token>`).
  return cleanFrontmatterDisplayText(collapsed).replace(/\s+/g, ' ').trim();
}

/**
 * Parse YAML frontmatter (`name`, `description`, `version`, `author`, `source`, and nested `metadata.*`) from a SKILL.md file.
 *
 * @param {string} text
 * @param {string} [fallbackName]
 * @param {{ sanitizeDisplay?: boolean }} [opts]
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown', { sanitizeDisplay = true } = {}) {
  const cleanDisplay = (val) => (sanitizeDisplay ? cleanFrontmatterDisplayText(val) : String(val ?? ''));
  // Keep `name` and `version` distinct from display sanitization so two skill directories whose names
  // differ only by a stripped control never merge in `scanSkills`, and a bidi-corrupted version string
  // never becomes valid semver and influences `planSkillDrift` replacement decisions. Display layers
  // (`sanitizeText`, `cleanSingleLine`) and `hm mcp-server` (`redactPayloadDeep`) sanitize them on output.
  /** @type {{ name: string, description: string, version: string | null, author: string | null, source: string | null, skillCategory?: string }} */
  const result = {
    name: fallbackName,
    description: '',
    version: null,
    author: null,
    source: null,
  };
  if (typeof text !== 'string' || !text) return result;
  const parts = splitFrontmatter(text, { allowEllipsisClose: false, allowLeadingIndent: true });
  if (!parts.hasFrontmatter || parts.unclosed || parts.closeIdx + 1 + parts.bodyLines.length < 3) return result;
  const lines = parts.fmLines;

  let inMetadata = false;
  let metadataIndent = 0;
  let inDescBlock = false;
  let descBlockIndent = 0;
  const descLines = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    if (inDescBlock) {
      if (!trimmed) {
        descLines.push('');
        continue;
      }
      if (indent > descBlockIndent) {
        descLines.push(trimmed);
        continue;
      }
      inDescBlock = false;
      if (descLines.length > 0) {
        result.description = cleanFrontmatterDescription(descLines.join(' '), sanitizeDisplay);
      }
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inMetadata && indent <= metadataIndent) {
      inMetadata = false;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    if (indent === 0) {
      if (key === 'metadata' && !rawVal) {
        inMetadata = true;
        metadataIndent = indent;
        continue;
      }
      if (key === 'name') {
        const val = stripYamlScalar(rawVal);
        if (val) result.name = val;
      } else if (key === 'description') {
        if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
          inDescBlock = true;
          descBlockIndent = indent;
          descLines.length = 0;
        } else {
          const scalar = stripYamlScalar(rawVal);
          if (scalar) result.description = cleanFrontmatterDescription(scalar, sanitizeDisplay);
        }
      } else if (key === 'version') {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author') {
        const val = cleanDisplay(stripYamlScalar(rawVal)).trim();
        if (val) result.author = val;
      } else if (key === 'skillcategory' || key === 'skill-category') {
        result.skillCategory = stripYamlScalar(rawVal);
      } else if (key === 'source') {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    } else if (inMetadata) {
      if (key === 'version' && !result.version) {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author' && !result.author) {
        const val = cleanDisplay(stripYamlScalar(rawVal)).trim();
        if (val) result.author = val;
      } else if ((key === 'skillcategory' || key === 'skill-category') && !result.skillCategory) {
        result.skillCategory = stripYamlScalar(rawVal);
      } else if (key === 'source' && !result.source) {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    }
  }

  if (inDescBlock && descLines.length > 0) {
    result.description = cleanFrontmatterDescription(descLines.join(' '), sanitizeDisplay);
  }

  return result;
}
