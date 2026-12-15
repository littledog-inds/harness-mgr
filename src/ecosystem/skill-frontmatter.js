// SKILL.md YAML frontmatter parser shared by the skill inventory (`skills.js`) and the
// progressive-disclosure measurement (`skill-tiers.js`).

import { sanitizeDisplayUrl, stripYamlScalar } from './shared.js';

/**
 * Parse YAML frontmatter (`name`, `description`, `version`, `author`, `source`, and nested `metadata.*`) from a SKILL.md file.
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown') {
  /** @type {{ name: string, description: string, version: string | null, author: string | null, source: string | null, skillCategory?: string }} */
  const result = {
    name: fallbackName,
    description: '',
    version: null,
    author: null,
    source: null,
  };
  if (typeof text !== 'string' || !text) return result;
  const lines = text.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== '---') return result;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return result;

  let inMetadata = false;
  let metadataIndent = 0;
  let inDescBlock = false;
  let descBlockIndent = 0;
  const descLines = [];

  for (let i = 1; i < endIdx; i++) {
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
        result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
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
          const val = stripYamlScalar(rawVal);
          if (val) result.description = val.replace(/\s+/g, ' ').trim();
        }
      } else if (key === 'version') {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author') {
        const val = stripYamlScalar(rawVal);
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
        const val = stripYamlScalar(rawVal);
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
    result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
  }

  return result;
}
