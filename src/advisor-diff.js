// Secret-redacted config diff preview and snippet scrubbing helpers for Settings Advisor (#895).

import { stripAnsi } from './text.js';
import { computeRedactedLineDiff, renderUnifiedDiff } from './diff.js';
import { redactSecretsText } from './redaction.js';
import { parseJsoncWithSpans } from './parsers/jsonc.js';
import {
  SECRET_FIELD_KEY_RE,
  SENSITIVE_CONTAINER_KEY_RE,
  redactStructuredConfigText,
} from './structured-redaction.js';
import { maskTomlInlineTableStrings } from './advisor-toml.js';

const PURE_ENV_PLACEHOLDER_RE =
  /^(?:|\[REDACTED[^\]]*\]|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\{env:[A-Za-z_][A-Za-z0-9_]*\})$/;
const COMMAND_OR_AUTH_KEY_RE = /(?:command|cmd|args|hook|script|refresh|auth)/i;

/**
 * Scrub any secrets from a config snippet, command, or log text.
 * @param {string} text
 * @param {{ filePath?: string, format?: 'json' | 'toml' | 'yaml' | null }} [opts]
 * @returns {string}
 */
export function scrubAdvisorSecretText(text, opts = {}) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const structured =
    opts.format || opts.filePath
      ? redactStructuredConfigText(raw, { filePath: opts.filePath || '', format: opts.format || undefined })
      : raw;
  return redactSecretsText(structured);
}

function isSensitiveJsonKey(key) {
  return SENSITIVE_CONTAINER_KEY_RE.test(key) || SECRET_FIELD_KEY_RE.test(key) || COMMAND_OR_AUTH_KEY_RE.test(key);
}

function astValuesEqual(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'array') {
    if (a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      if (!astValuesEqual(a.items[i], b.items[i])) return false;
    }
    return true;
  }
  if (a.type === 'object') {
    if (a.props.length !== b.props.length) return false;
    const bMap = new Map(b.props.map((p) => [p.key, p.valNode]));
    for (const p of a.props) {
      if (!bMap.has(p.key)) return false;
      if (!astValuesEqual(p.valNode, bMap.get(p.key))) return false;
    }
    return true;
  }
  return Object.is(a.value, b.value);
}

function applySpanEdits(src, edits) {
  if (edits.length === 0) return src;
  edits.sort((a, b) => a.start - b.start);
  /** @type {string[]} */
  const parts = [];
  let cursor = 0;
  for (const ed of edits) {
    if (ed.start < cursor) continue;
    if (ed.start > cursor) parts.push(src.slice(cursor, ed.start));
    parts.push(ed.text);
    cursor = ed.end;
  }
  if (cursor < src.length) parts.push(src.slice(cursor));
  return parts.join('');
}

function collectJsonMaskEdits(node, src, edits, { insideSensitive, unchanged, ctxLines }) {
  if (!node) return;
  if (unchanged && ctxLines === 0) {
    const maskText = insideSensitive ? '"[REDACTED]"' : '"[unchanged]"';
    if (node.type !== 'object' && node.type !== 'array') {
      edits.push({ start: node.start, end: node.end, text: maskText });
      return;
    }
    const isMultiline = src.slice(node.start, node.end).includes('\n');
    if (!isMultiline) {
      const isEmpty = node.type === 'object' ? node.props.length === 0 : node.items.length === 0;
      if (!isEmpty) edits.push({ start: node.start, end: node.end, text: maskText });
      return;
    }
    if (node.type === 'object') {
      for (const p of node.props) {
        collectJsonMaskEdits(p.valNode, src, edits, {
          insideSensitive: insideSensitive || isSensitiveJsonKey(p.key),
          unchanged: true,
          ctxLines,
        });
      }
      return;
    }
    for (const item of node.items) {
      collectJsonMaskEdits(item, src, edits, { insideSensitive, unchanged: true, ctxLines });
    }
    return;
  }
  if (node.type === 'object') {
    for (const p of node.props) {
      collectJsonMaskEdits(p.valNode, src, edits, {
        insideSensitive: insideSensitive || isSensitiveJsonKey(p.key),
        unchanged: false,
        ctxLines,
      });
    }
    return;
  }
  if (node.type === 'array') {
    for (const item of node.items) {
      collectJsonMaskEdits(item, src, edits, { insideSensitive, unchanged: false, ctxLines });
    }
    return;
  }
  if (!insideSensitive) return;
  if (node.type === 'string' && PURE_ENV_PLACEHOLDER_RE.test(node.value.trim())) return;
  edits.push({ start: node.start, end: node.end, text: '"[REDACTED]"' });
}

function maskJsonPairForDiff(beforeText, afterText, ctxLines) {
  if (typeof beforeText !== 'string' || typeof afterText !== 'string') {
    return { safeBefore: beforeText, safeAfter: afterText };
  }
  let beforeAst;
  let afterAst;
  try {
    beforeAst = parseJsoncWithSpans(beforeText);
    afterAst = parseJsoncWithSpans(afterText);
  } catch {
    return { safeBefore: beforeText, safeAfter: afterText };
  }
  /** @type {Array<{ start: number, end: number, text: string }>} */
  const beforeEdits = [];
  /** @type {Array<{ start: number, end: number, text: string }>} */
  const afterEdits = [];

  const walkPair = (bNode, aNode, insideSensitive) => {
    if (bNode?.type === 'object' && aNode?.type === 'object') {
      const bMap = new Map(bNode.props.map((p) => [p.key, p]));
      const aMap = new Map(aNode.props.map((p) => [p.key, p]));
      for (const bp of bNode.props) {
        const childSensitive = insideSensitive || isSensitiveJsonKey(bp.key);
        const ap = aMap.get(bp.key);
        if (ap && astValuesEqual(bp.valNode, ap.valNode)) {
          collectJsonMaskEdits(bp.valNode, beforeText, beforeEdits, {
            insideSensitive: childSensitive,
            unchanged: true,
            ctxLines,
          });
          collectJsonMaskEdits(ap.valNode, afterText, afterEdits, {
            insideSensitive: childSensitive,
            unchanged: true,
            ctxLines,
          });
        } else if (ap) {
          walkPair(bp.valNode, ap.valNode, childSensitive);
        } else {
          collectJsonMaskEdits(bp.valNode, beforeText, beforeEdits, {
            insideSensitive: childSensitive,
            unchanged: false,
            ctxLines,
          });
        }
      }
      for (const ap of aNode.props) {
        if (!bMap.has(ap.key)) {
          const childSensitive = insideSensitive || isSensitiveJsonKey(ap.key);
          collectJsonMaskEdits(ap.valNode, afterText, afterEdits, {
            insideSensitive: childSensitive,
            unchanged: false,
            ctxLines,
          });
        }
      }
      return;
    }
    collectJsonMaskEdits(bNode, beforeText, beforeEdits, { insideSensitive, unchanged: false, ctxLines });
    collectJsonMaskEdits(aNode, afterText, afterEdits, { insideSensitive, unchanged: false, ctxLines });
  };

  walkPair(beforeAst, afterAst, false);
  return {
    safeBefore: applySpanEdits(beforeText, beforeEdits),
    safeAfter: applySpanEdits(afterText, afterEdits),
  };
}

/**
 * Generate a secret-redacted before/after unified diff preview for a config mutation.
 * Never returns raw unredacted secrets.
 *
 * @param {string} beforeContent
 * @param {string} afterContent
 * @param {{
 *   filePath?: string,
 *   format?: 'json' | 'toml' | 'yaml' | null,
 *   homeDir?: string,
 *   maxLines?: number,
 *   contextLines?: number,
 * }} [opts]
 */
export function buildRedactedConfigDiffPreview(beforeContent, afterContent, opts = {}) {
  const format = opts.format || undefined;
  const filePath = opts.filePath || '';
  const ctxLines = Number.isInteger(opts.contextLines) ? opts.contextLines : 0;
  let safeBefore = beforeContent;
  let safeAfter = afterContent;
  if (format === 'toml') {
    safeBefore = maskTomlInlineTableStrings(beforeContent);
    safeAfter = maskTomlInlineTableStrings(afterContent);
  } else if (format === 'json') {
    const maskedPair = maskJsonPairForDiff(beforeContent, afterContent, ctxLines);
    safeBefore = maskedPair.safeBefore;
    safeAfter = maskedPair.safeAfter;
  }
  const diffResult = computeRedactedLineDiff(safeBefore, safeAfter, {
    filePath,
    format,
    homeDir: opts.homeDir,
    contextLines: ctxLines,
  });
  const rendered = renderUnifiedDiff(diffResult, {
    width: 120,
    leftLabel: 'before',
    rightLabel: 'after',
    changesOnly: true,
    contextLines: ctxLines,
  });
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 40;
  // Document-level structured secret redaction already ran inside computeRedactedLineDiff().
  // Apply plain-text secret scrubbing only here so standalone diff lines are not reparsed as broken JSON.
  const rawLines = (Array.isArray(rendered) ? rendered : []).map((line) =>
    redactSecretsText(stripAnsi(String(line)))
  );
  const truncated = rawLines.length > maxLines;
  const lines = truncated
    ? [...rawLines.slice(0, maxLines - 1), `... (${rawLines.length - (maxLines - 1)} more diff lines)`]
    : rawLines;
  return {
    identical: Boolean(diffResult.identical),
    stats: {
      added: diffResult.stats?.added || 0,
      removed: diffResult.stats?.removed || 0,
      modified: diffResult.stats?.modified || 0,
    },
    lines,
    text: lines.join('\n'),
    truncated,
  };
}
