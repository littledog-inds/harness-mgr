// Single-source Markdown YAML frontmatter splitter and domain parsers (#300).
// Unifies the 7 frontmatter scanners across skill inventory, skill disclosure, skill splitter,
// lazy-load toggles, rules budget/MDC, doctor instruction audit, and effective-rules resolution.
// Keep this file dependency-free (imports only ./yaml.js).

import { parseYamlFlowArray, stripYamlScalar } from './yaml.js';

/**
 * Split a YAML-frontmatter Markdown document into BOM, EOL, frontmatter lines, verbatim
 * frontmatter raw text, and body lines/text.
 *
 * @param {string} rawText
 * @param {{ allowEllipsisClose?: boolean, allowLeadingIndent?: boolean }} [opts]
 * @returns {{
 *   bom: string,
 *   eol: '\r\n' | '\n',
 *   hasBomBeforeFrontmatter: boolean,
 *   hasFrontmatter: boolean,
 *   unclosed: boolean,
 *   openLine: string,
 *   closeLine: string,
 *   closeIdx: number,
 *   fmLines: string[],
 *   bodyLines: string[],
 *   frontmatterRaw: string,
 *   body: string,
 *   bodyStartLine: number,
 * }}
 */
export function splitFrontmatter(rawText, { allowEllipsisClose = true, allowLeadingIndent = false } = {}) {
  const src = typeof rawText === 'string' ? rawText : '';
  const bom = src.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? src.slice(1) : src;
  /** @type {'\r\n' | '\n'} */
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);

  const isOpen = (line) => (allowLeadingIndent ? line.trim() === '---' : /^---[ \t]*$/.test(line));
  const isClose = (line) => {
    if (allowLeadingIndent) {
      const t = line.trim();
      return t === '---' || (allowEllipsisClose && t === '...');
    }
    return allowEllipsisClose ? /^(?:---|\.\.\.)[ \t]*$/.test(line) : /^---[ \t]*$/.test(line);
  };

  const hasBomBeforeFrontmatter = Boolean(bom && lines.length > 0 && isOpen(lines[0] || ''));
  if (lines.length === 0 || !isOpen(lines[0] || '')) {
    return {
      bom,
      eol,
      hasBomBeforeFrontmatter,
      hasFrontmatter: false,
      unclosed: false,
      openLine: '---',
      closeLine: '---',
      closeIdx: -1,
      fmLines: [],
      bodyLines: lines,
      frontmatterRaw: '',
      body: text,
      bodyStartLine: 1,
    };
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (isClose(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return {
      bom,
      eol,
      hasBomBeforeFrontmatter,
      hasFrontmatter: true,
      unclosed: true,
      openLine: lines[0],
      closeLine: '---',
      closeIdx: -1,
      fmLines: [],
      bodyLines: [],
      frontmatterRaw: '',
      body: '',
      bodyStartLine: 1,
    };
  }

  const fmLines = lines.slice(1, closeIdx);
  const bodyLines = lines.slice(closeIdx + 1);
  const frontmatterRaw = lines.slice(0, closeIdx + 1).join(eol) + eol;
  const body = bodyLines.join(eol);
  return {
    bom,
    eol,
    hasBomBeforeFrontmatter,
    hasFrontmatter: true,
    unclosed: false,
    openLine: lines[0],
    closeLine: lines[closeIdx],
    closeIdx,
    fmLines,
    bodyLines,
    frontmatterRaw,
    body,
    bodyStartLine: closeIdx + 2,
  };
}

/**
 * Extract the verbatim YAML frontmatter block, BOM, EOL style, and body from a SKILL.md string.
 * Preserves every byte of existing frontmatter and custom metadata untouched.
 *
 * @param {string} rawText
 * @returns {{ bom: string, eol: '\r\n' | '\n', hasFrontmatter: boolean, frontmatterRaw: string, body: string, bodyStartLine: number }}
 */
export function extractFrontmatterRaw(rawText) {
  const src = typeof rawText === 'string' ? rawText : '';
  const parts = splitFrontmatter(src, { allowEllipsisClose: false, allowLeadingIndent: true });
  // Preserve legacy semantics: require at least 3 lines (opening, closing, and body/trailing newline)
  // and fall back to the full un-BOM'd text when frontmatter is absent or unclosed.
  const text = parts.bom ? src.slice(1) : src;
  if (!parts.hasFrontmatter || parts.unclosed || parts.closeIdx < 1 || (parts.closeIdx + 1 + parts.bodyLines.length) < 3) {
    return { bom: parts.bom, eol: parts.eol, hasFrontmatter: false, frontmatterRaw: '', body: text, bodyStartLine: 1 };
  }
  return {
    bom: parts.bom,
    eol: parts.eol,
    hasFrontmatter: true,
    frontmatterRaw: parts.frontmatterRaw,
    body: parts.body,
    bodyStartLine: parts.bodyStartLine,
  };
}

/**
 * Normalize a single glob scalar into an array of trimmed glob patterns.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function splitGlobScalar(raw) {
  const scalar = stripYamlScalar(raw);
  if (!scalar) return [];
  return scalar
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Parse YAML frontmatter from a Cursor `.cursor/rules/*.mdc` rule file without external dependencies.
 * Extracts `description`, `globs` (normalized to `string[]`), and `alwaysApply` (`boolean`).
 *
 * @param {string} rawText
 * @returns {{
 *   hasFrontmatter: boolean,
 *   unclosed: boolean,
 *   description: string | null,
 *   globs: string[],
 *   alwaysApply: boolean,
 *   body: string,
 * }}
 */
export function parseMdcFrontmatter(rawText) {
  const empty = {
    hasFrontmatter: false,
    unclosed: false,
    description: null,
    globs: /** @type {string[]} */ ([]),
    alwaysApply: false,
    body: typeof rawText === 'string' ? rawText : '',
  };
  if (typeof rawText !== 'string' || !rawText) return empty;

  const parts = splitFrontmatter(rawText, { allowEllipsisClose: true, allowLeadingIndent: false });
  if (!parts.hasFrontmatter) {
    return { ...empty, body: parts.body };
  }
  if (parts.unclosed) {
    return {
      hasFrontmatter: true,
      unclosed: true,
      description: null,
      globs: [],
      alwaysApply: false,
      body: '',
    };
  }

  const { fmLines } = parts;
  const body = parts.bodyLines.join('\n');
  /** @type {string | null} */
  let description = null;
  /** @type {string[]} */
  const globs = [];
  let alwaysApply = false;

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line || /^[ \t]*#/.test(line) || /^[ \t]/.test(line)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rawVal = match[2].trim();

    if (key === 'alwaysapply' || key === 'always_apply') {
      const scalar = stripYamlScalar(rawVal);
      if (scalar && /^true$/i.test(scalar)) {
        alwaysApply = true;
      } else if (scalar && /^false$/i.test(scalar)) {
        alwaysApply = false;
      }
      continue;
    }

    if (key === 'description') {
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        const blockLines = [];
        let j = i + 1;
        while (j < fmLines.length) {
          const next = fmLines[j];
          if (/^[ \t]+/.test(next)) {
            blockLines.push(next.trim());
            j++;
          } else if (next.trim() === '') {
            blockLines.push('');
            j++;
          } else {
            break;
          }
        }
        i = j - 1;
        const joined = blockLines.join(rawVal.startsWith('>') ? ' ' : '\n').trim();
        description = joined || null;
      } else {
        description = stripYamlScalar(rawVal);
      }
      continue;
    }

    if (key === 'globs' || key === 'glob') {
      if (!rawVal) {
        let j = i + 1;
        while (j < fmLines.length) {
          const next = fmLines[j];
          if (/^[ \t]*#/.test(next) || !next.trim()) {
            j++;
            continue;
          }
          const listItem = /^[ \t]+-[ \t]+(.+)$/.exec(next);
          if (!listItem) break;
          const parsedItem = stripYamlScalar(listItem[1]);
          if (parsedItem) globs.push(parsedItem);
          j++;
        }
        i = j - 1;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        for (const item of parseYamlFlowArray(rawVal)) {
          globs.push(item);
        }
      } else {
        for (const item of splitGlobScalar(rawVal)) {
          globs.push(item);
        }
      }
    }
  }

  return {
    hasFrontmatter: true,
    unclosed: false,
    description,
    globs: [...new Set(globs)],
    alwaysApply,
    body,
  };
}

/**
 * Return true when a `.claude/rules/*.md` file has non-empty `paths:` or `globs:` frontmatter,
 * meaning Claude Code loads it conditionally rather than unconditionally at startup.
 *
 * @param {string} rawText
 * @returns {boolean}
 */
export function hasPathScopedClaudeFrontmatter(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const parts = splitFrontmatter(rawText, { allowEllipsisClose: true, allowLeadingIndent: false });
  if (!parts.hasFrontmatter || parts.unclosed) return false;
  const { fmLines } = parts;
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line || /^[ \t]*#/.test(line) || /^[ \t]/.test(line)) continue;
    const match = /^(paths|globs)[ \t]*:[ \t]*(.*)$/i.exec(line);
    if (!match) continue;
    const rawVal = match[2].trim();
    if (rawVal) {
      if (rawVal === '[]') continue;
      if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        if (parseYamlFlowArray(rawVal).length > 0) return true;
        continue;
      }
      if (stripYamlScalar(rawVal)) return true;
    } else {
      for (let j = i + 1; j < fmLines.length; j++) {
        const next = fmLines[j];
        if (/^[ \t]*#/.test(next) || !next.trim()) continue;
        if (/^[ \t]+-[ \t]+\S/.test(next)) return true;
        break;
      }
    }
  }
  return false;
}

/**
 * Parse Copilot `.github/instructions/*.instructions.md` YAML frontmatter `applyTo` scalar.
 *
 * @param {string} rawText
 * @returns {string | null}
 */
export function parseCopilotApplyTo(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const parts = splitFrontmatter(rawText, { allowEllipsisClose: true, allowLeadingIndent: false });
  if (!parts.hasFrontmatter || parts.unclosed) return null;
  for (const line of parts.fmLines) {
    const m = /^applyTo[ \t]*:[ \t]*(.*)$/i.exec(line);
    if (!m) continue;
    const val = stripYamlScalar(m[1].trim());
    if (val) return val;
  }
  return null;
}
